// The self-report Connect sends the Houzs IT Hub (POST /api/v1/sys/health): its
// shape, the hub's limits and what each number means. Pure, so
// scripts/smoke-health-report.mjs checks it without a database; the reads and the
// send are in health-report.ts.
//
// Levels: the hub pages IT on `db.ok = false`, on failed storage and on any
// "critical" check, so critical means "something is not working now". A backlog
// that is merely there is "ok" or "warning".

export type HealthStatus = "ok" | "warning" | "critical" | "off";
export type HealthCheck = { key: string; label: string; value: string; status: HealthStatus; summary: string; detail?: string };
export type HealthProblem = { at: string; what: string; where?: string | null; error?: string | null };
export type Probe = { ok: boolean; latency_ms: number; error?: string };

export type HealthReport = {
  ok: boolean;
  time: string;
  published_at?: string;
  db: Probe;
  storage?: { bound: boolean; ok: boolean; latency_ms: number };
  counts: Record<string, number>;
  checks: HealthCheck[];
  problems: HealthProblem[];
};

/** null = that read did not work, which is said as such and never counted as zero. */
export type HealthInput = {
  now: Date;
  buildId: string;
  db: Probe;
  storage: { bound: boolean; ok: boolean; latency_ms: number };
  /**
   * Parts of failed24h that are nobody's fault here: unreachable24h, the customer's number cannot receive (131026);
   * held24h, WhatsApp held the message back itself (130472, 131049). unknown24h: WhatsApp did not say whether it
   * took the message, so the customer may have it.
   */
  messages: { in24h: number; out24h: number; failed24h: number; unreachable24h: number; held24h: number; unknown24h: number; waiting: number } | null;
  size: { databaseBytes: number; connectBytes: number } | null;
  automations: { failedCalls24h: number; stuck: number; overdue: number } | null;
  drip: { overdue: number } | null;
  /** manual: the ERP has the payment in its own list and a person must put it on the order. */
  payments: { pending: number; manyTries: number; blocked: number; manual: number } | null;
  /** Payment slips still to check; late = more than one working day. */
  slips: { waiting: number; late: number } | null;
  /** WhatsApp deliveries: unfinished after 10 minutes, and given to a person who has not closed them. */
  deliveries: { unfinished: number; person: number } | null;
  /** Customers' answers the ERP does not have yet: being sent again, or given to a person. */
  answers: { waiting: number; person: number } | null;
  /** The daily copies of the ERPs' staff lists that are set up here. goodHours: since the last good one, null = none in 8 days. */
  staffLists: { name: string; last: string | null; goodHours: number | null }[] | null;
  /** errors11m: the last five runs before this one (one every 2 minutes). */
  ticks: { errors24h: number; errors2h: number; errors1h: number; errors11m: number } | null;
  /** Errors counted in the last 24 hours (lib/screen-errors-store.ts). */
  errors: { server: number; screen: number } | null;
  /** Calls to Claude and their failures (connect.ai_usage), so an Anthropic outage is seen. */
  ai: { calls1h: number; errors1h: number; calls24h: number; errors24h: number } | null;
  /** The login check's siteverify, probed: while it does not answer, NO login works (it fails closed). */
  turnstile: { configured: boolean; ok: boolean; latency_ms: number; badSecret?: boolean } | null;
  problems: HealthProblem[];
};

/** Hub limits (docs/system-api.md of the IT Hub, read 2026-12-26). */
export const MAX_COUNTS = 40;
export const MAX_CHECKS = 40;
export const MAX_PROBLEMS = 30;

/** An error or reason without the values it may carry: query parameters, emails, phone numbers, URL queries. */
export function scrub(text: unknown): string {
  return String(text ?? "")
    .split(/\r?\nparams:/)[0]
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "(email)")
    .replace(/\?[^\s"']+/g, "?...")
    .replace(/\+?\d[\d -]{6,}\d/g, "(number)")
    .trim();
}

// next.config.ts stamps a commit id in CI (not a time, so nothing is sent) or a
// base-36 millisecond clock on a local build.
export function publishedAt(buildId: string, now: Date): string | undefined {
  if (!/^[0-9a-z]{8}$/.test(buildId)) return undefined;
  const ms = parseInt(buildId, 36);
  return ms >= Date.UTC(2025, 0, 1) && ms <= now.getTime() + 86_400_000 ? new Date(ms).toISOString() : undefined;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function check(key: string, label: string, value: string, status: HealthStatus, summary: string, detail?: string): HealthCheck {
  return {
    key,
    label,
    value: value.slice(0, 40),
    status,
    summary: summary.slice(0, 200),
    ...(detail && status !== "ok" ? { detail: detail.slice(0, 400) } : {}),
  };
}

const unread = (key: string, label: string) =>
  check(key, label, "?", "warning", "Could not be checked.", "IT: look at the Worker logs for HEALTH_REPORT.");

function messageChecks(m: HealthInput["messages"]): HealthCheck[] {
  if (!m) return [unread("messages_failed", "Messages not delivered"), unread("messages_waiting", "Messages waiting to send")];
  // Half of everything failing, on more than a handful, is sending broken and not a few bad phone numbers.
  const broken = m.failed24h >= 20 && m.failed24h * 2 >= m.out24h;
  // A number that cannot receive, and a message WhatsApp holds back, are not faults of the system: nothing
  // here can be fixed, and the sender is told in the app. They are still said; only the others raise a warning.
  const faults = m.failed24h - m.unreachable24h - m.held24h;
  const why = [
    m.unreachable24h ? `${m.unreachable24h} because the customer's number cannot receive` : "",
    m.held24h ? `${m.held24h} held back by WhatsApp` : "",
    m.unknown24h ? `${m.unknown24h} not known if delivered` : "",
  ].filter(Boolean);
  const failedOf = `${m.failed24h} of ${m.out24h} messages sent in 24 hours failed`;
  return [
    check(
      "messages_failed",
      "Messages not delivered",
      String(m.failed24h),
      broken ? "critical" : faults ? "warning" : "ok",
      !m.failed24h
        ? `${plural(m.out24h, "message")} sent in 24 hours, none failed`
        : [failedOf, ...why].join(", "),
      broken
        ? "Most messages are failing. Check the WhatsApp account and its payment in Meta, then System Logs."
        : "Open System Logs, Message history, filter Failed, and resend or call the customer. Not known if delivered: ask the customer first, they may have it."
    ),
    check(
      "messages_waiting",
      "Messages waiting to send",
      String(m.waiting),
      m.waiting >= 50 ? "critical" : m.waiting ? "warning" : "ok",
      m.waiting ? `${plural(m.waiting, "message")} still not sent after 15 minutes` : "Nothing is stuck waiting",
      "Open System Logs, Message history, filter Waiting. If the number keeps growing, tell IT."
    ),
  ];
}

// The last 24 hours lie wholly on Monday to Friday, Malaysia time (UTC+8, no
// daylight saving): both ends are weekdays. A quiet weekend is not a fault.
// Exported for the webhook-intake rows of the details' services list.
export function weekdayWindow(now: Date): boolean {
  return [now.getTime(), now.getTime() - 86_400_000].every((ms) => {
    const day = new Date(ms + 8 * 3_600_000).getUTCDay();
    return day >= 1 && day <= 5;
  });
}

// Load is information, not an alarm, except when nothing at all moved: then
// messages may not be reaching Connect.
function trafficCheck(m: HealthInput["messages"], now: Date): HealthCheck {
  if (!m) return unread("traffic", "Messages handled");
  const total = m.in24h + m.out24h;
  const silent = total === 0 && weekdayWindow(now);
  return check(
    "traffic",
    "Messages handled",
    String(total),
    silent ? "warning" : "ok",
    silent ? "No messages in 24 h on weekdays: WhatsApp intake may be broken" : `${plural(total, "message")} in 24 h`,
    "Send a WhatsApp message to the company number. If it does not appear in the Inbox, tell IT."
  );
}

const size = (bytes: number) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;

// A measurement only: the disk limit is not known to this code, so no level is invented.
function sizeCheck(s: HealthInput["size"]): HealthCheck {
  if (!s) return unread("db_size", "Database size");
  return check(
    "db_size",
    "Database size",
    size(s.databaseBytes),
    "ok",
    `${size(s.databaseBytes)} in the database shared with the ERP, ${size(s.connectBytes)} of it Connect's`
  );
}

function automationChecks(a: HealthInput["automations"], d: HealthInput["drip"]): HealthCheck[] {
  const failed = a ? a.failedCalls24h + a.stuck : 0;
  return [
    a
      ? check(
          "automation_failed",
          "Automations with errors",
          String(failed),
          failed ? "warning" : "ok",
          failed ? `${a.failedCalls24h} could not reach another system, ${a.stuck} stopped halfway (24 hours)` : "No automation errors in 24 hours",
          "Open the automation's run history. If an order was not updated, update it in the ERP by hand."
        )
      : unread("automation_failed", "Automations with errors"),
    a
      ? check(
          "automation_overdue",
          "Delayed automation steps",
          String(a.overdue),
          a.overdue >= 50 ? "critical" : a.overdue ? "warning" : "ok",
          a.overdue ? `${plural(a.overdue, "step")} more than 15 minutes late` : "Delayed steps run on time",
          "The scheduler is behind. If this does not go down in 30 minutes, tell IT."
        )
      : unread("automation_overdue", "Delayed automation steps"),
    d
      ? check(
          "drip_overdue",
          "Follow-up messages",
          String(d.overdue),
          d.overdue >= 50 ? "critical" : d.overdue ? "warning" : "ok",
          d.overdue ? `${plural(d.overdue, "follow-up")} more than 15 minutes late` : "Follow-ups are sent on time",
          "The scheduler is behind. If this does not go down in 30 minutes, tell IT."
        )
      : unread("drip_overdue", "Follow-up messages"),
  ];
}

function paymentCheck(p: HealthInput["payments"]): HealthCheck {
  if (!p) return unread("erp_payments", "Payments to the ERP");
  const waiting = p.pending + p.blocked + p.manual;
  return check(
    "erp_payments",
    "Payments to the ERP",
    String(waiting),
    p.blocked || p.manual || p.manyTries ? "warning" : "ok",
    waiting
      ? `${p.manual} not on the order until a person finishes them in the ERP, ${p.blocked} the ERP did not take, ${p.pending} being sent (${p.manyTries} tried 10 times or more)`
      : "The ERP took every confirmed payment, or a colleague keyed it in there",
    "Payments, Confirmed: open each one that is not on the order and check the order in the ERP. Already there: press Already keyed in the ERP. Not there: finish it in the ERP. One the ERP did not take can also be reopened, corrected and confirmed again."
  );
}

/** The moment one working day (24 hours, Saturday and Sunday left out, Malaysia time) before `now`. Public holidays are not known here. */
export function oneWorkingDayBefore(now: Date): Date {
  const OFFSET = 8 * 3_600_000;
  const DAY = 86_400_000;
  let t = now.getTime() + OFFSET;
  let left = DAY;
  for (;;) {
    // The start of the day that `t` is in, or ends.
    const start = Math.ceil(t / DAY - 1) * DAY;
    const weekday = new Date(start).getUTCDay();
    const free = weekday === 0 || weekday === 6;
    if (!free && t - start >= left) return new Date(t - left - OFFSET);
    if (!free) left -= t - start;
    t = start;
  }
}

function slipCheck(s: HealthInput["slips"]): HealthCheck {
  if (!s) return unread("slips_waiting", "Payment slips to check");
  return check(
    "slips_waiting",
    "Payment slips to check",
    String(s.late),
    s.late ? "warning" : "ok",
    s.late
      ? `${plural(s.late, "payment slip")} not checked for more than one working day, ${s.waiting} waiting in all`
      : s.waiting
        ? `${plural(s.waiting, "slip")} waiting, none for more than one working day`
        : "No payment slip is waiting",
    "Open Payments, To check, and confirm or reject the oldest first."
  );
}

function deliveryCheck(d: HealthInput["deliveries"]): HealthCheck {
  if (!d) return unread("messages_unfinished", "Customer messages not finished");
  return check(
    "messages_unfinished",
    "Customer messages not finished",
    String(d.unfinished + d.person),
    // Connect finishes them by itself within minutes. One that is still there means that this does not work.
    d.unfinished ? "critical" : d.person ? "warning" : "ok",
    d.unfinished || d.person
      ? `${d.unfinished} not finished after 10 minutes, ${d.person} need a person to look`
      : "Every message WhatsApp sent us was finished",
    "Super Admin: System Logs, Webhook deliveries. Open the customer's chat, answer if nobody did, then press I have dealt with it. Not finished after 10 minutes: tell IT now."
  );
}

function answerCheck(a: HealthInput["answers"]): HealthCheck {
  if (!a) return unread("erp_answers", "Customer answers to the ERP");
  return check(
    "erp_answers",
    "Customer answers to the ERP",
    String(a.waiting + a.person),
    a.waiting || a.person ? "warning" : "ok",
    a.waiting || a.person ? `${a.waiting} being sent again, ${a.person} need a person` : "No customer answer is waiting for the ERP",
    "Super Admin: System Logs, Webhook deliveries, source Customer answers to the ERP. Enter the answer on the order in the ERP, then press I have dealt with it."
  );
}

function staffListCheck(lists: HealthInput["staffLists"]): HealthCheck {
  const key = "staff_lists";
  const label = "Staff lists from the ERPs";
  if (!lists) return unread(key, label);
  if (!lists.length) return check(key, label, "Off", "off", "Not set up here");
  const wrong = lists.flatMap((l) => {
    const good = l.goodHours === null ? "no good copy in 8 days" : `last good copy ${plural(Math.round(l.goodHours), "hour")} ago`;
    if (l.last === "blocked") return [`${l.name}: stopped for safety, too many people to switch off, ${good}`];
    if (l.last === "error") return [`${l.name}: failed, ${good}`];
    return l.goodHours === null || l.goodHours > 26 ? [`${l.name}: ${good}`] : [];
  });
  return check(
    key,
    label,
    wrong.length ? String(wrong.length) : "OK",
    wrong.length ? "warning" : "ok",
    wrong.length ? wrong.join(". ") : "Copied in the last 26 hours",
    "New staff may not be able to sign in, and people who left may still be. IT: System Logs, Webhook deliveries, newest staff list row. Stopped for safety: check the ERP's list, then copy it from Settings, Team."
  );
}

function tickCheck(t: HealthInput["ticks"]): HealthCheck {
  if (!t) return unread("scheduled_jobs", "Scheduled jobs");
  return check(
    "scheduled_jobs",
    "Scheduled jobs",
    String(t.errors24h),
    // A run comes every 2 minutes and does what the one before could not, so a single failure mends itself:
    // it is listed and raises nothing. Five in a row, or half of an hour's runs, is work not being done.
    t.errors11m >= 5 || t.errors1h >= 15 ? "critical" : t.errors2h >= 3 || t.errors24h >= 5 ? "warning" : "ok",
    t.errors24h ? `${plural(t.errors24h, "run")} had an error in 24 hours, ${t.errors2h} in the last 2 hours` : "No errors in 24 hours",
    "Open System Logs and look at the cron errors. Tell IT if they keep coming."
  );
}

// A server failure is something staff met; a few screen errors in a day can be a phone that lost its signal.
function errorCheck(e: HealthInput["errors"]): HealthCheck {
  if (!e) return unread("errors_24h", "Errors");
  const total = e.server + e.screen;
  return check(
    "errors_24h",
    "Errors",
    String(total),
    e.server || e.screen >= 10 ? "warning" : "ok",
    total ? `${e.server} failed on the server, ${e.screen} seen on staff screens (24 hours)` : "No errors in 24 hours",
    "IT: open System Logs, Webhook deliveries, source Screen errors."
  );
}

// Retries are their own rows, so a blip shows a few errors among good calls.
// The light is for failure that holds: most of an hour failing, or a failing
// day — an Anthropic outage or a dead key, not one overloaded answer.
function aiCheck(a: HealthInput["ai"]): HealthCheck {
  if (!a) return unread("ai_errors", "AI calls to Claude");
  const outage = a.calls1h >= 5 && a.errors1h === a.calls1h;
  const elevated = (a.errors1h >= 3 && a.errors1h * 2 >= a.calls1h) || (a.errors24h >= 10 && a.errors24h * 2 >= a.calls24h);
  return check(
    "ai_errors",
    "AI calls to Claude",
    String(a.errors24h),
    outage ? "critical" : elevated ? "warning" : "ok",
    !a.calls24h
      ? "No AI calls in 24 hours"
      : a.errors24h
        ? `${a.errors24h} of ${plural(a.calls24h, "AI call")} failed in 24 hours, ${a.errors1h} of ${a.calls1h} in the last hour`
        : `${plural(a.calls24h, "AI call")} in 24 hours, none failed`,
    outage
      ? "Every AI call is failing: customers get no AI reply and receipts are not read. IT: check status.anthropic.com, then the API key and System Logs."
      : "AI replies and receipt reading fail for some customers. IT: check status.anthropic.com and System Logs; a colleague answers the chats meanwhile."
  );
}

function turnstileCheck(t: HealthInput["turnstile"]): HealthCheck {
  const key = "turnstile";
  const label = "Login check (Turnstile)";
  if (!t) return unread(key, label);
  if (!t.configured) return check(key, label, "Off", "off", "Not set up: logins here do not ask Turnstile");
  if (t.badSecret)
    return check(key, label, "Refused", "critical", "Turnstile refuses our secret: every login is blocked", "Nobody can sign in (the login fails closed). IT: check TURNSTILE_SECRET_KEY on the Worker against the Cloudflare dashboard now.");
  if (!t.ok)
    return check(key, label, "Down", "critical", "Turnstile did not answer: every login is blocked", "Nobody can sign in while Turnstile is down (the login fails closed). IT: check cloudflarestatus.com; people already signed in keep working.");
  return check(key, label, `${t.latency_ms} ms`, "ok", "Answering");
}

export function buildHealthReport(i: HealthInput): HealthReport {
  const counts: Record<string, number> = {};
  if (i.messages) {
    counts.messages_in_24h = i.messages.in24h;
    counts.messages_out_24h = i.messages.out24h;
    counts.messages_failed_24h = i.messages.failed24h;
    counts.messages_unreachable_24h = i.messages.unreachable24h;
    counts.messages_held_by_whatsapp_24h = i.messages.held24h;
    counts.messages_unknown_24h = i.messages.unknown24h;
    counts.messages_waiting_over_15m = i.messages.waiting;
  }
  if (i.size) {
    counts.database_size_mb = Math.round(i.size.databaseBytes / 1024 ** 2);
    counts.connect_size_mb = Math.round(i.size.connectBytes / 1024 ** 2);
  }
  if (i.automations) {
    counts.automation_failed_calls_24h = i.automations.failedCalls24h;
    counts.automation_stuck = i.automations.stuck;
    counts.automation_overdue = i.automations.overdue;
  }
  if (i.drip) counts.drip_overdue = i.drip.overdue;
  if (i.payments) {
    counts.payments_pending_erp = i.payments.pending;
    counts.payments_blocked_erp = i.payments.blocked;
    counts.payments_to_finish_in_erp = i.payments.manual;
  }
  if (i.slips) counts.payment_slips_late = i.slips.late;
  if (i.deliveries) {
    counts.deliveries_unfinished = i.deliveries.unfinished;
    counts.deliveries_for_person = i.deliveries.person;
  }
  if (i.answers) {
    counts.erp_answers_waiting = i.answers.waiting;
    counts.erp_answers_for_person = i.answers.person;
  }
  if (i.ticks) counts.tick_errors_24h = i.ticks.errors24h;
  if (i.errors) counts.errors_24h = i.errors.server + i.errors.screen;
  if (i.ai) {
    counts.ai_calls_24h = i.ai.calls24h;
    counts.ai_errors_24h = i.ai.errors24h;
  }

  const database = check(
    "database",
    "Database",
    i.db.ok ? `${i.db.latency_ms} ms` : "Down",
    i.db.ok ? "ok" : "critical",
    i.db.ok ? "Answering" : "The database did not answer",
    "Staff cannot read or send chats. IT: check Supabase and Hyperdrive now."
  );
  const storage = check(
    "files",
    "File storage",
    !i.storage.bound ? "Missing" : i.storage.ok ? "OK" : "Down",
    !i.storage.bound || !i.storage.ok ? "critical" : "ok",
    !i.storage.bound ? "File storage is not connected" : i.storage.ok ? "Answering" : "File storage did not answer",
    "Photos and files in chats may not open. IT: check the R2 bucket."
  );
  // With the database down the other reads were not tried: five "could not be checked" lines would bury the one fault.
  const checks = i.db.ok
    ? [database, storage, trafficCheck(i.messages, i.now), sizeCheck(i.size), ...messageChecks(i.messages), ...automationChecks(i.automations, i.drip), deliveryCheck(i.deliveries), answerCheck(i.answers), paymentCheck(i.payments), slipCheck(i.slips), staffListCheck(i.staffLists), tickCheck(i.ticks), errorCheck(i.errors), aiCheck(i.ai), turnstileCheck(i.turnstile)]
    : [database, storage];

  const published = publishedAt(i.buildId, i.now);
  return {
    ok: i.db.ok,
    time: i.now.toISOString(),
    ...(published ? { published_at: published } : {}),
    db: { ...i.db, ...(i.db.error ? { error: i.db.error.slice(0, 200) } : {}) },
    storage: i.storage,
    counts: Object.fromEntries(Object.entries(counts).slice(0, MAX_COUNTS)),
    checks: checks.slice(0, MAX_CHECKS),
    problems: [...i.problems]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, MAX_PROBLEMS)
      .map((p) => ({
        at: p.at.slice(0, 40),
        what: p.what.slice(0, 200),
        where: p.where ? p.where.slice(0, 120) : null,
        error: p.error ? scrub(p.error).slice(0, 300) : null,
      })),
  };
}
