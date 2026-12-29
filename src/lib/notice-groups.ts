import type { Notice } from "@/lib/notifications";

/*
  How the bell groups what lib/notifications.ts returns: "To do" (someone must act)
  and "Updates" (good to know). Pure, runs in the browser; test scripts/smoke-notice-groups.mjs.
*/

export type RowKind = "wait" | "reminder" | "failed" | "sync" | "request" | "alert" | "customer" | "colleague" | "brief" | "report";
export type NoticeRow = {
  key: string;
  kind: RowKind;
  name: string;
  text: string;
  href: string;
  at: string;
  /** wait: when the customer wrote. */
  since?: string;
};

/** Rows a group shows before "Show all": room for one of every kind that is to do. */
export const FIRST_ROWS = 6;

const TODO_ORDER: RowKind[] = ["wait", "reminder", "failed", "sync", "report", "request", "alert"];

/** Meta's code in words a salesperson can act on; any other reason stays as Meta wrote it. */
const FAILED_WORDS: Record<string, string> = {
  "131026": "This number may not be on WhatsApp",
  "131047": "Over 24 hours since the customer wrote: send a template",
  "131049": "WhatsApp held back this marketing message",
};

function kindOf(n: Notice): RowKind {
  switch (n.kind) {
    case "sla":
    case "noReply":
      return "wait";
    case "followUp":
      return "reminder";
    case "failedSend":
      return "failed";
    case "syncFailed":
      return "sync";
    case "accessRequest":
      return "request";
    case "newMessage":
      return "customer";
    case "mention":
      return "colleague";
    case "report":
      return "report";
    case "brief":
      return n.alert ? "alert" : "brief";
  }
}

/** `items` newest first, as recentNotices returns them. */
export function groupNotices(items: Notice[]): { todo: NoticeRow[]; updates: NoticeRow[] } {
  const latest = new Map<string, string>();
  for (const n of items) if (n.kind === "newMessage" && !latest.has(n.href)) latest.set(n.href, n.body);

  const todo: NoticeRow[] = [];
  const updates: NoticeRow[] = [];
  const seen = new Set<string>();
  const waiting = new Set(items.filter((n) => kindOf(n) === "wait").map((n) => n.href));
  items.forEach((n, i) => {
    const kind = kindOf(n);
    // The waiting row already says it, with the message in it.
    if (kind === "customer" && waiting.has(n.href)) return;
    // One row per chat and kind. A colleague's messages, and briefs and alerts, are each their own.
    const own = kind === "colleague" || kind === "brief" || kind === "alert" || kind === "report" || n.href === "/settings/ai-connector";
    const key = own ? `${kind}:${n.href}:${n.at}:${i}` : `${kind}:${n.href}`;
    if (seen.has(key)) return;
    seen.add(key);
    const text =
      kind === "wait"
        ? [n.note, latest.get(n.href)].filter(Boolean).join(" · ")
        : kind === "reminder"
          ? "" // the label says it
          : kind === "failed"
            ? (FAILED_WORDS[/^\d+/.exec(n.body)?.[0] ?? ""] ?? n.body)
            : n.body;
    (TODO_ORDER.includes(kind) ? todo : updates).push({ key, kind, name: n.name ?? n.title, text, href: n.href, at: n.at, since: n.since });
  });
  // By kind, and the oldest first: it has waited longest.
  const from = (r: NoticeRow) => r.since ?? r.at;
  todo.sort((a, b) => TODO_ORDER.indexOf(a.kind) - TODO_ORDER.indexOf(b.kind) || (from(a) < from(b) ? -1 : from(a) > from(b) ? 1 : 0));
  return { todo, updates };
}

/** The first rows of a group: one of every kind keeps a place, the rest go to the top of the list. Order unchanged. */
export function firstRows(rows: NoticeRow[], max = FIRST_ROWS): NoticeRow[] {
  const keep = new Set(rows.filter((r, i) => rows.findIndex((x) => x.kind === r.kind) === i).slice(0, max));
  for (const r of rows) {
    if (keep.size >= max) break;
    keep.add(r);
  }
  return rows.filter((r) => keep.has(r));
}

/** How long a customer has waited, in the largest units that matter. */
export function waited(since: string, now: number): { unit: "m" | "h" | "d" | "d1"; n: number; m: number } {
  const min = Math.max(0, Math.floor((now - new Date(since).getTime()) / 60_000));
  if (min < 60) return { unit: "m", n: min, m: 0 };
  if (min < 1440) return { unit: "h", n: Math.floor(min / 60), m: min % 60 };
  const n = Math.floor(min / 1440);
  return { unit: n === 1 ? "d1" : "d", n, m: 0 };
}
