// The maintenance switch, as this server knows it. The IT Hub holds the switch; every server
// asks it and remembers the answer. Nothing here uses the database, which may be what is
// being upgraded.
//
// A last answer of "open" is used at once and asked again behind the request; a save does so only
// while that answer is younger than 90 seconds. Without an answer, or with a closing ahead or in
// force, the hub is asked first, 1.5 seconds at most.
// When the hub does not answer, the copy in the file store is read too and the newer one counts.

import { rawFetch } from "../raw-fetch";

const HUB_STATE_URL = "https://support.houzscentury.com/api/system-upgrade/state";
const FRESH_MS = 15_000;
const HUB_LIMIT_MS = 1_500;
const SAVED_LIMIT_MS = 1_000;
/** A server that has only just started and knows nothing waits this long before it takes "open" for granted. */
const FIRST_LIMIT_MS = 5_000;
/** The screens close at startsAt; the server takes saves this much longer. */
export const CLOSING_MS = 90_000;
/** A planned closing changes nothing until this long before it starts. */
const SOON_MS = 15 * 60_000;
/** A save is taken on an "open" the hub confirmed at most this long ago. */
export const SAVE_TRUSTS_MS = 90_000;
const CONFIRMED_WITHIN_MS = 5 * 60_000;
const SAVE_SOON_AGAIN_MS = 60_000;
const LONGEST_OVERRIDE_MS = 24 * 60 * 60_000;
const CODE = /^[A-Z0-9]{2,12}(-TEST)?$/;

export type UpgradeEnv = Pick<CloudflareEnv, "SYSTEM_UPGRADE_CODE" | "SYSTEM_UPGRADE_FORCE_OPEN_UNTIL" | "FILES" | "CONNECT_PREVIEW" | "CONNECT_STAGING">;
export type UpgradePhase = "open" | "soon" | "closed";

/** From and to, as the line for staff names them. */
export interface Dates {
  startsAt: string;
  expectedEndAt: string | null;
}
export interface UpgradeWindow {
  changedAt: number;
  on: boolean;
  windowId: string | null;
  startsAt: number | null;
  serverClosesAt: number | null;
  expectedEndAt: string | null;
  note: string;
  testerHash: string | null;
  /** From when staff may be told of a plan; null for a closing within minutes. */
  announceFrom: number | null;
  /** An announced plan that was called off, until the time it would have started. */
  cancelled: Dates | null;
}
/** `confirmedAt` is when the hub itself last said so, never when a copy was read. */
interface Known {
  window: UpgradeWindow;
  confirmedAt: number;
}
export interface UpgradeStatus {
  phase: UpgradePhase;
  window: UpgradeWindow | null;
  forcedOpen: boolean;
  forcedOpenUntil: number | null;
}
export type KeepAlive = (work: Promise<unknown>) => void;

interface Memory {
  known: Known | null;
  saved: Known | null;
  checkedAt: number;
  acceptedAskedAt: number;
  asking: { since: number; answer: Promise<void> } | null;
}

const memories = new Map<string, Memory>();
const logged = new Set<string>();

function logOnce(key: string, message: string): void {
  if (logged.has(key)) return;
  logged.add(key);
  console.error(`[system-upgrade] ${message}`);
}

/** This system's code. Never guessed: a test copy without one must not follow the live switch. */
export function upgradeCode(env: UpgradeEnv): string | null {
  const code = (env.SYSTEM_UPGRADE_CODE ?? "").trim();
  if (CODE.test(code)) return code;
  logOnce("code", "SYSTEM_UPGRADE_CODE is not set: the maintenance gate is off");
  return null;
}

export const upgradeKey = (code: string, rest: string): string => `system-upgrade/${code}/${rest}`;

const instant = (v: unknown): number | null => {
  const at = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(at) ? at : null;
};
function datesOf(v: unknown): Dates | null {
  const r = v as { startsAt?: unknown; expectedEndAt?: unknown } | null | undefined;
  const startsAt = instant(r?.startsAt);
  const end = instant(r?.expectedEndAt);
  return startsAt === null ? null : { startsAt: new Date(startsAt).toISOString(), expectedEndAt: end === null ? null : new Date(end).toISOString() };
}

function readWindow(raw: unknown): UpgradeWindow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.changedAt !== "number" || !Number.isFinite(r.changedAt) || typeof r.on !== "boolean") return null;
  const startsAt = instant(r.startsAt);
  if (r.on && startsAt === null) return null;
  // The hub sends {"en": "...", "zh": ""}; the saved copy holds the words alone.
  const note = typeof r.note === "string" ? r.note : (r.note as { en?: unknown } | null | undefined)?.en;
  const end = instant(r.expectedEndAt);
  return {
    changedAt: r.changedAt,
    on: r.on,
    windowId: typeof r.windowId === "string" ? r.windowId : null,
    startsAt,
    serverClosesAt: startsAt === null ? null : Math.max(instant(r.serverClosesAt) ?? 0, startsAt + CLOSING_MS),
    expectedEndAt: end === null ? null : new Date(end).toISOString(),
    note: typeof note === "string" ? note.slice(0, 500) : "",
    testerHash: typeof r.testerHash === "string" && /^[0-9a-f]{64}$/i.test(r.testerHash) ? r.testerHash.toLowerCase() : null,
    announceFrom: r.on ? instant(r.announceFrom) : null,
    cancelled: r.on ? null : datesOf(r.cancelled),
  };
}

const NEVER_CLOSED: UpgradeWindow = {
  changedAt: 0, on: false, windowId: null, startsAt: null, serverClosesAt: null, expectedEndAt: null, note: "", testerHash: null, announceFrom: null, cancelled: null,
};

/** A closing is near or in force as far as this server knows, confirmed or not. */
const closingDue = ({ on, startsAt }: UpgradeWindow, now: number): boolean => on && startsAt !== null && now >= startsAt - SOON_MS;

/** What staff are told days ahead. Only said, never acted on: the phase is still "open". */
export function announced({ phase, window }: UpgradeStatus, now: number): { planned: Dates | null; cancelled: Dates | null } {
  const none = { planned: null, cancelled: null };
  if (phase !== "open" || !window) return none;
  const { on, startsAt, expectedEndAt, announceFrom, cancelled } = window;
  if (on) return startsAt !== null && now < startsAt && announceFrom !== null && now >= announceFrom ? { ...none, planned: { startsAt: new Date(startsAt).toISOString(), expectedEndAt } } : none;
  return cancelled && now < Date.parse(cancelled.startsAt) ? { ...none, cancelled } : none;
}

function phaseOf(known: Known, now: number): UpgradePhase {
  const { serverClosesAt } = known.window;
  if (!closingDue(known.window, now) || serverClosesAt === null) return "open";
  if (now < serverClosesAt) return "soon";
  // A closing that was only planned when the hub was last heard may have been cancelled since.
  if (serverClosesAt - known.confirmedAt > CONFIRMED_WITHIN_MS) {
    logOnce(`unconfirmed:${known.window.changedAt}`, "a planned closing was not confirmed by the hub in time: staying open");
    return "open";
  }
  return "closed";
}

async function askHub(code: string): Promise<UpgradeWindow | null> {
  try {
    const res = await rawFetch()(HUB_STATE_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(HUB_LIMIT_MS) });
    if (!res.ok) return null;
    const body = (await res.json()) as { v?: unknown; systems?: Record<string, unknown> } | null;
    if (body?.v !== 1 || typeof body.systems !== "object" || body.systems === null) return null;
    return code in body.systems ? readWindow(body.systems[code]) : NEVER_CLOSED;
  } catch {
    return null;
  }
}

function readKnown(raw: unknown): Known | null {
  const r = raw as { window?: unknown; confirmedAt?: unknown } | null;
  const window = readWindow(r?.window);
  return window && typeof r?.confirmedAt === "number" ? { window, confirmedAt: r.confirmedAt } : null;
}

const newer = (a: Known, b: Known | null): boolean =>
  !b || a.window.changedAt > b.window.changedAt || (a.window.changedAt === b.window.changedAt && a.confirmedAt > b.confirmedAt);

const stateKey = (code: string) => upgradeKey(code, "state.json");
const store = (env: UpgradeEnv) => {
  if (!env.FILES) throw new Error("no file store");
  return env.FILES;
};

/** A pull request's preview uses the live file store and only reads it. Staging is marked as a preview too, but has its own. */
export const onLiveFiles = (env: UpgradeEnv): boolean => env.CONNECT_PREVIEW === "1" && env.CONNECT_STAGING !== "1";

/** Written only over an older copy, so a slow server can never put an old "closed" back. */
async function save(env: UpgradeEnv, code: string, known: Known): Promise<Known> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const object = await store(env).get(stateKey(code));
    const stored = object && readKnown(await new Response(object.body).json().catch(() => null));
    if (stored && !newer(known, stored)) return stored;
    if (onLiveFiles(env)) return known;
    const wrote = await store(env).put(stateKey(code), JSON.stringify(known), {
      onlyIf: object ? { etagMatches: object.etag } : { etagDoesNotMatch: "*" },
    });
    if (wrote) return known;
  }
  throw new Error("another server kept changing the saved copy");
}

/** Each change once; a closing about to come also as time passes, so that the copy still counts when it comes. */
function worthSaving(known: Known, saved: Known | null): boolean {
  if (known.window.changedAt === 0) return false;
  if (!saved || known.window.changedAt !== saved.window.changedAt) return true;
  const closesAt = known.window.serverClosesAt;
  if (!closingDue(known.window, known.confirmedAt) || closesAt === null || saved.confirmedAt >= closesAt) return false;
  return known.confirmedAt >= closesAt || known.confirmedAt - saved.confirmedAt >= SAVE_SOON_AGAIN_MS;
}

async function learn(env: UpgradeEnv, code: string, memory: Memory, keepAlive: KeepAlive | null): Promise<void> {
  const askedAt = Date.now();
  const live = await askHub(code);
  if (live) {
    memory.checkedAt = Date.now();
    if (askedAt < memory.acceptedAskedAt) return;
    memory.acceptedAskedAt = askedAt;
    const known = { window: live, confirmedAt: askedAt };
    memory.known = known;
    if (!worthSaving(known, memory.saved)) return;
    const saving = save(env, code, known)
      .then((stored) => void (memory.saved = stored))
      .catch((e) => console.error("[system-upgrade] the saved copy was not written", e instanceof Error ? e.message : e));
    if (phaseOf(known, Date.now()) === "closed" || !keepAlive) await saving;
    else keepAlive(saving);
    return;
  }
  try {
    const object = await store(env).get(stateKey(code));
    const saved = object && readKnown(await new Response(object.body).json());
    if (saved && newer(saved, memory.known)) memory.known = saved;
    if (!memory.known) logOnce("unknown", "the hub and the saved copy gave no state: open");
  } catch (e) {
    console.error("[system-upgrade] the hub and the saved copy could not be read", e instanceof Error ? e.message : e);
  }
  // Only now: until the copy is read, whoever comes next has to wait for it too.
  memory.checkedAt = Date.now();
}

/** One question at a time, shared by everybody waiting. */
function ask(env: UpgradeEnv, code: string, memory: Memory, keepAlive: KeepAlive | null): Promise<void> {
  // A question left behind by a request that was cut off must not be waited for for ever.
  if (memory.asking && Date.now() - memory.asking.since < HUB_LIMIT_MS + SAVED_LIMIT_MS) return memory.asking.answer;
  const asking = { since: Date.now(), answer: Promise.resolve() };
  asking.answer = learn(env, code, memory, keepAlive).finally(() => {
    if (memory.asking === asking) memory.asking = null;
  });
  memory.asking = asking;
  keepAlive?.(asking.answer);
  return asking.answer;
}

function atMost(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<void>((done) => (timer = setTimeout(done, ms)))]).finally(() => clearTimeout(timer));
}

/** SYSTEM_UPGRADE_FORCE_OPEN_UNTIL opens this system whatever the hub says, for 24 hours at most. */
function forcedOpen(env: UpgradeEnv, now: number): number | null {
  const raw = (env.SYSTEM_UPGRADE_FORCE_OPEN_UNTIL ?? "").trim();
  if (!raw) return null;
  const until = instant(raw);
  if (until === null || until - now > LONGEST_OVERRIDE_MS) {
    logOnce(`override:${raw}`, "SYSTEM_UPGRADE_FORCE_OPEN_UNTIL is not a time within the next 24 hours: ignored");
    return null;
  }
  return until > now ? until : null;
}

/**
 * `trusts` is how old an "open" may be that this request takes without asking: for ever for reading,
 * SAVE_TRUSTS_MS for a save, 0 for WhatsApp, the scheduler and the status address, where nobody is waiting.
 */
export async function upgradeStatus(env: UpgradeEnv, code: string, keepAlive: KeepAlive | null, trusts = Infinity): Promise<UpgradeStatus> {
  const until = forcedOpen(env, Date.now());
  if (until !== null) return { phase: "open", window: null, forcedOpen: true, forcedOpenUntil: until };
  let memory = memories.get(code);
  if (!memory) memories.set(code, (memory = { known: null, saved: null, checkedAt: 0, acceptedAskedAt: 0, asking: null }));
  const before = memory.known;
  if (Date.now() - memory.checkedAt >= FRESH_MS) {
    const asking = ask(env, code, memory, keepAlive);
    // A server nobody used for a while may hold a plan it never heard confirmed: that is not "open".
    const openNow = before !== null && !closingDue(before.window, Date.now()) && Date.now() - before.confirmedAt <= trusts;
    if (!openNow || !keepAlive) await atMost(asking, before ? HUB_LIMIT_MS + SAVED_LIMIT_MS : FIRST_LIMIT_MS);
  }
  const { known } = memory;
  return { phase: known ? phaseOf(known, Date.now()) : "open", window: known?.window ?? null, forcedOpen: false, forcedOpenUntil: null };
}

/** For tests: a server that has just started. */
export function forgetUpgradeState(): void {
  memories.clear();
  logged.clear();
}
