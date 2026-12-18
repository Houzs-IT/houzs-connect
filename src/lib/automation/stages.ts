// What a tag MEANS — the pure half (owner decision 2026-12-16).
//
// Tags used to only pile up: a customer who confirmed, then asked to reschedule,
// carried both, so a tag said where a customer had once been, not where they are.
// Now the tags below are STAGES on a line. A conversation holds one stage per
// line: putting a stage on takes that line's other stages off, and hands the
// conversation to the person who works that stage.
//
//   Delivery line   Awaiting Confirm -> Confirmed <-> Pending Reschedule
//                   -> Driver Info Sent -> Out Today -> Completed | Not Completed
//   Service line    Case Open -> (the same six, for one leg of a Service Case)
//                   -> Closed
//
// "Out Today" and "Not Completed" are put on by the clock (stage-sweep.ts), from
// the date the customer confirmed; every other stage is put on by a flow.
//
// A WATCH tag is not a stage: it stays until someone takes it off, never moves
// the conversation to another person, and adds its watcher to the conversation
// instead — the balance is a second person's job on a conversation the
// scheduler still owns.
//
// No imports on purpose: scripts/smoke-stages.mjs pins all of this without a DB.

export type StageLine = "delivery" | "service";
export type StageRole = "scheduling" | "dispatch" | "service";

export const DELIVERY = {
  awaiting: "Delivery · Awaiting Confirm",
  confirmed: "Delivery · Confirmed",
  pendingReschedule: "Delivery · Pending Reschedule",
  driverInfoSent: "Delivery · Driver Info Sent",
  outToday: "Delivery · Out Today",
  completed: "Delivery · Completed",
  notCompleted: "Delivery · Not Completed",
} as const;

export const SERVICE = {
  caseOpen: "Service · Case Open",
  awaiting: "Service · Awaiting Confirm",
  confirmed: "Service · Confirmed",
  pendingReschedule: "Service · Pending Reschedule",
  driverInfoSent: "Service · Driver Info Sent",
  outToday: "Service · Out Today",
  completed: "Service · Completed",
  notCompleted: "Service · Not Completed",
  closed: "Service · Closed",
} as const;

export const WATCH = {
  balanceDue: "Payment · Balance Due",
  // Renamed by the owner 2026-12-18 (Delivery tags carry the Delivery prefix, the
  // service one the Service prefix). "Needs Agent" is gone: the question button
  // goes straight to the hand-off text.
  emOrder: "Delivery · EM Order",
  postageConfirmed: "Delivery · Postage Confirmed",
  overdueOrder: "Delivery · Overdue Order",
  noResponse: "Service · No Response",
} as const;

/** Who a stage hands the conversation to: a role, or "none" (nobody — the job is done). */
type StageOwner = StageRole | "none";

interface StageDef {
  line: StageLine;
  owner: StageOwner;
  color: string;
}

const AMBER = "#f5b301";
const ORANGE = "#f76808";
const BLUE = "#3e63dd";
const VIOLET = "#8e4ec6";
const GREEN = "#30a46c";
const RED = "#e5484d";
const TEAL = "#16695f";
const GREY = "#8b8d98";

const STAGES: Record<string, StageDef> = {
  [DELIVERY.awaiting]: { line: "delivery", owner: "scheduling", color: AMBER },
  [DELIVERY.confirmed]: { line: "delivery", owner: "scheduling", color: BLUE },
  [DELIVERY.pendingReschedule]: { line: "delivery", owner: "scheduling", color: ORANGE },
  [DELIVERY.driverInfoSent]: { line: "delivery", owner: "scheduling", color: TEAL },
  [DELIVERY.outToday]: { line: "delivery", owner: "dispatch", color: VIOLET },
  [DELIVERY.completed]: { line: "delivery", owner: "none", color: GREEN },
  [DELIVERY.notCompleted]: { line: "delivery", owner: "dispatch", color: RED },

  [SERVICE.caseOpen]: { line: "service", owner: "service", color: TEAL },
  [SERVICE.awaiting]: { line: "service", owner: "scheduling", color: AMBER },
  [SERVICE.confirmed]: { line: "service", owner: "scheduling", color: BLUE },
  [SERVICE.pendingReschedule]: { line: "service", owner: "scheduling", color: ORANGE },
  [SERVICE.driverInfoSent]: { line: "service", owner: "scheduling", color: TEAL },
  [SERVICE.outToday]: { line: "service", owner: "dispatch", color: VIOLET },
  // One leg done, the case still open: back to the after-sales owner.
  [SERVICE.completed]: { line: "service", owner: "service", color: GREEN },
  [SERVICE.notCompleted]: { line: "service", owner: "dispatch", color: RED },
  [SERVICE.closed]: { line: "service", owner: "none", color: GREY },
};

const WATCH_TAGS: Record<string, { watcher: StageRole; color: string; replaces?: string[] }> = {
  [WATCH.balanceDue]: { watcher: "dispatch", color: RED, replaces: ["balance collection"] },
  // Department colours for newly created tags: Delivery blue, Service orange.
  // `replaces` also lists the names these had before the rename, so a
  // conversation that still carries one cleans itself up.
  [WATCH.emOrder]: { watcher: "dispatch", color: BLUE, replaces: ["EM Order"] },
  [WATCH.postageConfirmed]: { watcher: "dispatch", color: BLUE, replaces: ["Postage Confirmed", "postage confirmed"] },
  [WATCH.overdueOrder]: { watcher: "dispatch", color: BLUE, replaces: ["Overdue Order", "overdue_order"] },
  [WATCH.noResponse]: { watcher: "dispatch", color: ORANGE, replaces: ["No Response", "unresponsive"] },
};

/** The names these stages had while tags only piled up. A stage going on takes
 *  its line's old names off as well, so a conversation cleans itself up the
 *  first time it moves. */
const LEGACY: Record<StageLine, string[]> = {
  delivery: ["scheduling", "pending reschedule"],
  service: ["service", "service scheduling", "service reschedule"],
};

/**
 * Who does which job, by the name on their Connect account, per company slug.
 * A company not listed here still gets the stages; nobody is assigned.
 */
const ROLE_MEMBERS: Record<string, Record<StageRole, string>> = {
  "houzs-century": { scheduling: "Syu", dispatch: "Syasya", service: "Farra Ellya" },
};

export interface TagEffect {
  /** Colour for the tag row when it is first created. */
  color: string | null;
  /** Other tags to take off the contact and its conversations. */
  remove: string[];
  /** Assign the conversation to this role; "none" clears it; null leaves it. */
  owner: StageRole | "none" | null;
  /** Add this role as a watcher of the conversation. */
  watcher: StageRole | null;
}

const NO_EFFECT: TagEffect = { color: null, remove: [], owner: null, watcher: null };

/** What putting `tag` on a conversation does besides adding it. */
export function tagEffect(tag: string): TagEffect {
  const stage = STAGES[tag];
  if (stage) {
    const siblings = Object.keys(STAGES).filter((t) => t !== tag && STAGES[t].line === stage.line);
    return {
      color: stage.color,
      remove: [...siblings, ...LEGACY[stage.line]],
      owner: stage.owner,
      watcher: null,
    };
  }
  const watch = WATCH_TAGS[tag];
  if (watch) {
    return { color: watch.color, remove: watch.replaces ? [...watch.replaces] : [], owner: null, watcher: watch.watcher };
  }
  return NO_EFFECT;
}

/** The line a stage tag belongs to, or null for any other tag. */
export function stageLine(tag: string): StageLine | null {
  return STAGES[tag]?.line ?? null;
}

/** The account name doing `role` at this company, or null when it has none. */
export function roleMemberName(companySlug: string | null | undefined, role: StageRole): string | null {
  return (companySlug && ROLE_MEMBERS[companySlug]?.[role]) || null;
}

// ── The day a stage is for ────────────────────────────────────────────────

/** Contact attribute holding the day a line's confirmed job is on (yyyy-mm-dd). */
export function stageDateKey(line: StageLine): string {
  return `stage_date_${line}`;
}

const DATE_IN_TEXT = /(\d{4})[/-](\d{1,2})[/-](\d{1,2})/g;

/** The earliest calendar date written in `text` ("2026/12/18", or one opener's
 *  "2026/12/20 (SO-2), 2026/12/18 (SO-1)") as yyyy-mm-dd; null when it has none. */
export function earliestDate(text: string | null | undefined): string | null {
  const found: string[] = [];
  for (const m of String(text ?? "").matchAll(DATE_IN_TEXT)) {
    const [y, mo, d] = [m[1], m[2].padStart(2, "0"), m[3].padStart(2, "0")];
    const iso = `${y}-${mo}-${d}`;
    const back = new Date(`${iso}T00:00:00Z`);
    if (!Number.isNaN(back.getTime()) && back.toISOString().slice(0, 10) === iso) found.push(iso);
  }
  return found.length ? found.sort()[0] : null;
}

/**
 * The attribute a stage reads its day from when a flow puts it on, or null for
 * a stage that carries no day. Confirmed reads the date that was on the message
 * the customer tapped (order-pin.ts PROPOSED_DATE_KEY); Driver Info Sent reads
 * the date on the driver card, which is the day the lorry actually goes.
 */
export function stageDateSource(tag: string): string | null {
  if (tag === DELIVERY.confirmed || tag === SERVICE.confirmed) return "proposed_date";
  if (tag === DELIVERY.driverInfoSent || tag === SERVICE.driverInfoSent) return "client_delivery_date";
  return null;
}

/** The stages the clock moves, per line: on the day, and once the day is over. */
export const CLOCK_MOVES: Record<StageLine, { dated: string[]; outToday: string; notCompleted: string }> = {
  delivery: {
    dated: [DELIVERY.confirmed, DELIVERY.driverInfoSent],
    outToday: DELIVERY.outToday,
    notCompleted: DELIVERY.notCompleted,
  },
  service: {
    dated: [SERVICE.confirmed, SERVICE.driverInfoSent],
    outToday: SERVICE.outToday,
    notCompleted: SERVICE.notCompleted,
  },
};

/**
 * Where the clock moves a conversation, or null to leave it. `today` and
 * `stageDate` are yyyy-mm-dd in the business's own timezone.
 *  - confirmed / driver info sent, and the day has come  -> Out Today
 *  - Out Today, and the day is over with no completion   -> Not Completed
 * A confirmed job whose day already passed unnoticed goes straight to Not
 * Completed, never to an "Out Today" that is not true.
 */
export function clockMove(tag: string, stageDate: string | null | undefined, today: string): string | null {
  const line = stageLine(tag);
  if (!line || !stageDate) return null;
  const move = CLOCK_MOVES[line];
  if (move.dated.includes(tag)) {
    if (stageDate === today) return move.outToday;
    return stageDate < today ? move.notCompleted : null;
  }
  if (tag === move.outToday) return stageDate < today ? move.notCompleted : null;
  return null;
}

/**
 * The ERP's stage signals (flows/stageSignals.ts): automations that send the
 * customer nothing and only move a tag. They act on a conversation that already
 * exists and never open one — a customer we have never messaged must not appear
 * in the inbox because their case was closed (stage-apply.ts applyStageSignal).
 */
export const STAGE_SIGNALS = {
  serviceLegCompleted: "Service Leg Completed",
  serviceCaseClosed: "Service Case Closed",
  balancePaid: "Balance Paid",
} as const;

export function isStageSignal(automation: string | null | undefined): boolean {
  return (Object.values(STAGE_SIGNALS) as string[]).includes(String(automation ?? "").trim());
}

/** Tags a customer's own reply takes off. */
export const CLEARED_BY_REPLY: readonly string[] = [WATCH.noResponse, "No Response"];
