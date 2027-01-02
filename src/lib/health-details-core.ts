// The lists behind Connect's health report, for the Houzs IT Hub (POST /api/v1/sys/health/details). Pure, so
// scripts/smoke-health-details.mjs checks it without a database; the reads and the send are in health-details.ts.
// The hub drops any field its docs/system-api.md does not name. What was not read says "not_measured", never "ok".

import { scrub, weekdayWindow, type HealthCheck, type HealthReport, type HealthStatus } from "@/lib/health-report-core";

export type DetailStatus = HealthStatus | "not_measured";
type Row = { status?: DetailStatus } & Record<string, string | number | null | undefined>;
export type DetailSection = { status: DetailStatus; summary: string; read_at: string | null; total: number; rows: Row[] };

const RANKS: Record<DetailStatus, number> = { off: 0, ok: 1, not_measured: 2, warning: 3, critical: 4 };
const worst = (rows: Row[]) => rows.reduce<DetailStatus>((a, r) => (r.status && RANKS[r.status] > RANKS[a] ? r.status : a), "off");
const isWrong = (r: Row) => r.status === "warning" || r.status === "critical";
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const unread = (summary: string): DetailSection => ({ status: "not_measured", summary, read_at: null, total: 0, rows: [] });

/**
 * The jobs of /api/cron, by the names it uses. `log`: once a day, and its real runs are its own System Logs rows of
 * that source; on every other tick it only finds that it is not due.
 */
export const JOBS: Record<string, { label: string; log?: string; waitsForKept?: boolean }> = {
  signOuts: { label: "Sign-outs kept during maintenance" },
  held: { label: "Messages kept during maintenance, put back" },
  pickUp: { label: "Messages that broke off, finished" },
  erpAnswers: { label: "Customer answers to the ERP, sent again" },
  delays: { label: "Automation steps that wait", waitsForKept: true },
  campaigns: { label: "Scheduled campaigns", waitsForKept: true },
  stages: { label: "Delivery day tags", waitsForKept: true },
  drip: { label: "Follow-up messages", waitsForKept: true },
  erpPayments: { label: "Confirmed payments to the ERP" },
  hubUsage: { label: "WhatsApp cost to IT Support, once a day", log: "hub" },
  hubAiUsage: { label: "AI cost to IT Support, once a day", log: "hub-ai" },
  proactive: { label: "AI morning briefs and alerts" },
  erpOrg: { label: "Staff list from Houzs ERP, once a day", log: "erp-org" },
  erpDirectory: { label: "Staff lists from Hookka and Conts, once a day", log: "erp-directory" },
  aiFiles: { label: "Clearing old AI files" },
  mcpQuestions: { label: "Clearing old AI questions" },
};

/** What the tick that sends this has just done. */
export type Tick = { summary: Record<string, unknown>; errors: Record<string, string> };
export type DayRun = { source: string; lastAt: string; lastGoodAt: string | null; lastType: string };
export type JobReads = { failed24h: Record<string, number>; daily: DayRun[] };

const DAY_MS = 86_400_000;

/** The tick leaves these out while messages kept during maintenance are not all back (api/cron/route.ts). */
function leftOut(job: string, tick: Tick): boolean {
  const held = tick.summary.held as { waiting?: boolean } | undefined;
  return Boolean(JOBS[job].waitsForKept && (tick.errors.held || held?.waiting));
}

/** The last good run of each job of every tick, kept between sends for the day one starts failing. */
export function goodRuns(before: Record<string, string>, tick: Tick, now: Date): Record<string, string> {
  return Object.fromEntries(
    Object.keys(JOBS).flatMap((job) => {
      const at = job in tick.errors || leftOut(job, tick) ? before[job] : now.toISOString();
      return at ? [[job, at]] : [];
    })
  );
}

export function jobsSection(tick: Tick, good: Record<string, string>, reads: JobReads | null, now: Date): DetailSection {
  const rows = Object.entries(JOBS).map(([job, { label, log }]): Row => {
    if (leftOut(job, tick)) {
      const note = "Did not run: messages kept during maintenance are still being put back";
      return { name: label, status: "not_measured", note, last_at: null, last_good_at: good[job] ?? null };
    }
    const error = tick.errors[job];
    const skipped = (tick.summary[job] as { skipped?: unknown } | undefined)?.skipped;
    if (!error && typeof skipped === "string" && /configured|not connected/.test(skipped)) {
      return { name: label, status: "off", note: "Not set up", last_at: null, last_good_at: null };
    }
    const failed = (reads?.failed24h[job] ?? 0) + (error ? 1 : 0);
    const failures = failed ? `Failed ${plural(failed, "time")} in 24 hours` : "";
    const why = error ? scrub(error) : "";
    const note = (more = "") => [more, failures, why].filter(Boolean).join(". ");
    if (!log) {
      if (!reads && !error) return { name: label, status: "not_measured", note: "It ran just now. Its failures today could not be read", last_at: now.toISOString(), last_good_at: good[job] ?? null };
      return { name: label, status: failed ? "warning" : "ok", note: note(), last_at: now.toISOString(), last_good_at: good[job] ?? null };
    }
    if (!reads) return { name: label, status: error ? "warning" : "not_measured", note: note("Its last run could not be read"), last_at: null, last_good_at: null };
    const run = reads.daily.find((d) => d.source === log);
    const late = !run?.lastGoodAt || now.getTime() - Date.parse(run.lastGoodAt) > 2 * DAY_MS;
    const stopped = run?.lastType.endsWith(":blocked") ? "It stopped itself because too many people would be switched off" : "";
    return {
      name: label,
      status: late || failed || stopped ? "warning" : "ok",
      note: note(stopped || (late ? "No good run in the last 2 days" : "")),
      last_at: run?.lastAt ?? null,
      last_good_at: run?.lastGoodAt ?? null,
    };
  });
  const wrong = rows.filter(isWrong);
  const waiting = Object.keys(JOBS).filter((job) => leftOut(job, tick)).length;
  const fine = waiting ? `${plural(waiting, "job")} waiting for the messages kept during maintenance` : `${plural(rows.length, "job")}, none failed in 24 hours`;
  return {
    status: worst(rows),
    summary: wrong.length ? `${wrong.length} of ${plural(rows.length, "job")} failed or late` : reads ? fine : "The failures of today could not be read",
    read_at: now.toISOString(),
    total: rows.length,
    rows: rows.sort((a, b) => RANKS[b.status ?? "off"] - RANKS[a.status ?? "off"]),
  };
}

export type ErrorRead = { kind: string; path: string; name: string; version: string; n: number; last: string; total: number };

export function errorsSection(errors: ErrorRead[] | null, card: HealthCheck | undefined, now: Date, why: string): DetailSection {
  if (!errors) return unread(why);
  const total = errors[0]?.total ?? 0;
  return {
    status: card?.status ?? "not_measured",
    summary: total ? `${plural(total, "kind")} of error in 24 hours` : "No error in 24 hours",
    read_at: now.toISOString(),
    total,
    rows: errors.map((e) => ({
      kind: e.kind === "server" ? "Request failed" : "Error on the page",
      place: e.path,
      message: `${e.name}, version ${e.version}`,
      count: e.n,
      people: null, // who met it is not kept
      last_at: e.last,
    })),
  };
}

export type NumberRead = { at: string; numbers: { name: string | null; connection: string | null; qualityRating: string | null; limitTier: string | null }[] };

const QUALITY: Record<string, string> = { GREEN: "good quality", YELLOW: "medium quality", RED: "low quality" };
const LIMITS: Record<string, string> = { "50": "50", "250": "250", "1K": "1,000", "2K": "2,000", "10K": "10,000", "100K": "100,000" };
const CUT_OFF = ["BANNED", "RESTRICTED", "FLAGGED", "DELETED"];

// Only the business name of a number goes to the hub, never the number.
function numberRow(n: NumberRead["numbers"][number], i: number, at: string): Row & { status: DetailStatus } {
  const connected = n.connection === "CONNECTED";
  const tier = (n.limitTier ?? "").replace("TIER_", "");
  const limit = tier === "UNLIMITED" ? "no daily limit" : LIMITS[tier] ? `up to ${LIMITS[tier]} customers a day` : "daily limit not given";
  const quality = QUALITY[n.qualityRating ?? ""] ?? "quality not rated yet";
  return {
    name: `WhatsApp number: ${n.name ?? `number ${i + 1}`}`,
    status: CUT_OFF.includes(n.connection ?? "") ? "critical" : !connected || n.qualityRating === "RED" || n.qualityRating === "YELLOW" ? "warning" : "ok",
    value: `${connected ? "Connected" : `Not connected (${(n.connection ?? "no answer").toLowerCase()})`}, ${quality}, ${limit}`,
    note: !connected ? "Messages from this number do not go out. Open Settings, Phone numbers" : isLow(n.qualityRating) ? "Customers block or report messages from it. Send fewer campaigns, or Meta lowers its daily limit" : "",
    last_at: at,
  };
}
const isLow = (quality: string | null) => quality === "RED" || quality === "YELLOW";

/**
 * Meta is not asked: this is what it answered when somebody last opened Settings, Phone numbers. Good for a day.
 * A number Meta cut off stays cut off until it is read again: falling silent would tell people it was fixed.
 */
function numberRows(read: NumberRead | null, now: Date) {
  const rows = (read?.numbers ?? []).map((n, i) => numberRow(n, i, read!.at));
  return read && isOld(read, now) ? rows.filter((r) => r.status === "critical") : rows;
}
const isOld = (read: NumberRead, now: Date) => now.getTime() - Date.parse(read.at) > DAY_MS;
const NOT_READ = "Not read in the last 24 hours. Opening Settings, Phone numbers in Connect reads it from Meta";

/** The number's own card on the report, so that a blocked number is also told as an alert. */
export function numberCheck(read: NumberRead | null, now: Date): HealthCheck {
  const base = { key: "whatsapp_number", label: "WhatsApp numbers" };
  const rows = numberRows(read, now);
  if (!read || !rows.length) return { ...base, value: "Not measured", status: "off", summary: `${NOT_READ}.` };
  const wrong = rows.filter(isWrong);
  const status = worst(rows) as HealthStatus;
  const when = isOld(read, now) ? `On ${read.at.slice(0, 10)}, not read since. ` : "";
  return {
    ...base,
    value: wrong.length ? `${wrong.length} of ${read.numbers.length}` : "OK",
    status,
    summary: (wrong.length ? when + wrong.map((r) => `${r.name}: ${r.value}. ${r.note}`).join(". ") : `${plural(rows.length, "number")} connected, good quality`).slice(0, 200),
  };
}

/** An outside system that POSTs into Connect, and when it last got through its secret check. */
export type IntakeRow = { name: string; configured: boolean; lastAt: string | null };

const agoText = (lastAt: string, now: Date): string => {
  const hours = Math.max(0, (now.getTime() - Date.parse(lastAt)) / 3_600_000);
  return hours < 1 ? "Under an hour ago" : hours < 48 ? `${Math.round(hours)} h ago` : `${plural(Math.round(hours / 24), "day")} ago`;
};

/**
 * Silence is only a fault on a window that is all weekdays, the same rule as the
 * report's own traffic check: drivers deliver and the ERPs post on working days.
 */
function intakeRows(intakes: IntakeRow[] | null, now: Date): Row[] {
  if (!intakes) return [{ name: "Webhooks in", status: "not_measured", value: "", note: "Could not be read", last_at: null }];
  return intakes.map((i): Row => {
    if (!i.configured) return { name: i.name, status: "off", value: "Off", note: "Not set up: its secret is not on the Worker", last_at: null };
    const heard = i.lastAt !== null && now.getTime() - Date.parse(i.lastAt) <= DAY_MS;
    const silent = !heard && weekdayWindow(now);
    return {
      name: i.name,
      status: silent ? "warning" : "ok",
      value: i.lastAt ? agoText(i.lastAt, now) : "Never",
      note: silent ? "Nothing received in 24 h on weekdays: the sender may be down, or its key wrong since a rotation. IT: check the sending system and its secret" : "",
      last_at: i.lastAt,
    };
  });
}

export function servicesSection(read: NumberRead | null, intakes: IntakeRow[] | null, report: HealthReport, now: Date): DetailSection {
  const numbers = numberRows(read, now);
  const fresh = read !== null && numbers.length > 0 && !isOld(read, now);
  const files = report.checks.find((c) => c.key === "files");
  const rows: Row[] = [
    ...numbers,
    ...(fresh ? [] : [{ name: "WhatsApp numbers", status: "not_measured" as const, value: "", note: NOT_READ, last_at: read?.at ?? null }]),
    { name: "File storage", status: files?.status ?? "not_measured", value: files?.value ?? "", note: files?.status === "ok" ? "" : files?.summary ?? "", last_at: now.toISOString() },
    ...intakeRows(intakes, now),
  ];
  const wrong = rows.filter(isWrong);
  return { status: worst(rows), summary: wrong[0] ? `${wrong[0].name}: ${wrong[0].value}` : fresh ? "WhatsApp numbers and file storage are fine" : "WhatsApp numbers not read in the last 24 hours", read_at: now.toISOString(), total: rows.length, rows };
}

export function databaseSection(report: HealthReport, now: Date): DetailSection {
  const at = now.toISOString();
  const size = report.checks.find((c) => c.key === "db_size");
  const sized = size && size.value !== "?";
  const rows: Row[] = [
    { name: "Answer time", status: !report.db.ok ? "critical" : report.db.latency_ms >= 2000 ? "warning" : "ok", value: report.db.ok ? `${report.db.latency_ms} ms` : "Did not answer", note: "", read_at: at },
    { name: "Size", status: sized ? size.status : "not_measured", value: sized ? size.value : "", note: size?.summary ?? "Could not be read", read_at: at },
    { name: "Memory, connections, long questions and largest tables", status: "not_measured", value: "", note: "Connect shares the database of Houzs ERP, which reads them. See the Houzs ERP page here", read_at: null },
  ];
  return { status: worst(rows), summary: `${rows[0].value}, ${sized ? size.value : "size not read"}. Load is on the Houzs ERP page`, read_at: at, total: rows.length, rows };
}

export const NOT_COUNTED = {
  sign_ins: unread("Connect does not count failed sign-ins for this report"),
  backups: unread("The daily copy of the database is checked by Houzs ERP, which shares it"),
};
