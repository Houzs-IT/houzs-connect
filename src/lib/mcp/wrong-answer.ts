// ---------------------------------------------------------------------------
// report_wrong_answer (phase 2, item 2) and the redaction behind the new
// mcp_calls fields (question_redacted, metric_ids, error_class, client_version).
//
// A staff member who can see a number that disagrees with the AI's number files
// it here. It only files a ticket, so it is read tier with no confirm step:
//
//   tool -> this file -> hub POST /api/v1/sys/tickets (Connect's existing
//           IT_HUB_API_KEY, X-Reporter-Id = the person) -> mcp_feedback row
//
// No customer's words or name are kept or sent (dropQuotes, dropFound): quoted
// text goes first, then contact names and chat sentences the database knows. A
// customer's message retold in other words cannot be recognised, so the tool
// also tells the AI to leave it out.
//
// Who and when come from the session, never from the arguments. A repeat of the
// same report (same call or question, same person, same Malaysia day) returns
// the ticket already filed instead of a second one, here and at the hub
// (idempotency_key). At most PER_DAY reports a person a day. No hub key: a clear
// "IT must set the hub key" answer and a logged attempt, never a silent drop.
//
// Pure: no DB, no env, no network of its own. server.ts passes the store, the
// hub settings and fetch; scripts/smoke-mcp-wrong-answer.mjs passes fakes.
// ---------------------------------------------------------------------------

/** Ticket defaults (owner defaults 2026-12-16). One constant each so they are easy to change. */
export const WRONG_ANSWER = {
  system: "CONNECT",
  systemName: "Houzs Connect",
  ticketType: "bug",
  ticketPriority: "medium",
  sourceKind: "mcp_error",
  /** Reports a person may file in 24 hours. */
  perDay: 20,
  /** The hub module the ticket is filed under. */
  module: "mcp",
} as const;

/** How long mcp_calls keeps question_redacted (days); the cron clears older ones. */
export const QUESTION_RETENTION_DAYS = 180;

const QUESTION_MAX = 300;
const ID_MAX = 80;

/** One date or a range ("2026-12-01 - 2026-12-15"), not a phone number. */
const isDates = (m: string): boolean => m.trim().split(/\s+(?:-\s+)?/).every((x) => /^(?:19|20)\d{2}-\d{1,2}(?:-\d{1,2})?$|^\d{1,2}$/.test(x)) && /^(?:19|20)\d{2}-/.test(m.trim());
const YEAR = /^(?:19|20)\d{2}$/;

/**
 * Secrets and personal numbers out: bearer tokens and API keys, JWTs, long
 * opaque strings, emails, Malaysian IC numbers, passport numbers, and phone,
 * bank and card numbers (any run of 7+ digits with spaces or dashes). Dates
 * stay. Whitespace collapsed, cut to `max` characters.
 */
export function scrubSecrets(input: unknown, max = QUESTION_MAX): string {
  return scrubTokens(input)
    .replace(/\b\d{6}-\d{2}-\d{4}\b/g, "[ic]")
    .replace(/\b[A-Za-z]\d{7,8}\b/g, "[id]")
    .replace(/\+?\(?\d[\d\s().-]{5,}\d/g, (m) => (isDates(m) || (m.match(/\d/g) ?? []).length < 7 ? m : "[number]"))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function scrubTokens(input: unknown): string {
  const s = typeof input === "string" || typeof input === "number" ? String(input) : "";
  return s
    .normalize("NFKC")
    .replace(/\bBearer\s+\S+/gi, "Bearer [token]")
    .replace(/\b(?:sk|pk|rk|hub|ghp|gho|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_\-]{6,}/gi, "[token]")
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]+)?/g, "[token]")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, "[token]");
}

/**
 * The question as mcp_calls keeps it: scrubbed of secrets AND of values (money,
 * counts, any number of 4+ digits except a year), so the log holds what was
 * asked, never what the answer was. At most 300 characters.
 */
export function redactQuestion(input: unknown): string {
  return scrubSecrets(input, 2000)
    .replace(/(?:RM|MYR|USD|SGD|\$)\s?\d[\d,]*(?:\.\d+)?/gi, "[n]")
    .replace(/\d[\d,]*\.\d+|\d{1,3}(?:,\d{3})+|\d{4,}/g, (m) => (YEAR.test(m) ? m : "[n]"))
    .slice(0, QUESTION_MAX);
}

/** Longest free text looked at; everything below runs on at most this much. */
const TEXT_MAX = 2000;

/**
 * The tools whose text is a question about using the app. Only these are logged:
 * a search text is mostly a customer's name, and a pasted text or a reply can be
 * a customer's own words.
 */
const QUESTION_ARG: Record<string, string> = { how_to: "question", glossary: "term", where_is: "thing", module_overview: "module" };

/** The raw question of a tool call, "" for every other tool. store.logCalls cleans it (cleanQuestion) before it is kept. */
export function questionOf(tool: string, args: Record<string, unknown>): string {
  const v = QUESTION_ARG[tool] ? args[QUESTION_ARG[tool]] : null;
  return typeof v === "string" ? v.slice(0, TEXT_MAX) : "";
}

export type CustomerText = { names: string[]; messages: string[] };
/** What the database recognises in a text (store.findCustomerText). */
export type FindCustomerText = (text: string, sentences: string[]) => Promise<CustomerText>;

/** A question as it may be kept or sent: quotes, customers' names and messages, secrets and personal numbers out. */
export async function cleanQuestion(input: unknown, find: FindCustomerText): Promise<string> {
  const t = dropQuotes(String(typeof input === "string" ? input : "").normalize("NFKC").slice(0, TEXT_MAX));
  if (!t.trim()) return "";
  const parts = sentences(t);
  return scrubSecrets(dropFound(t, await find(t, parts)));
}

/** Labels that may stand before a colon; anything else there reads as "Wong: my bed broke". */
const LABEL = /^(?:page|screen|filter|filters|date|dates|period|range|status|field|column|figure|metric|tab|menu|dashboard|inbox|report|channel|from|to|note|question|time)$/i;

/**
 * Where a customer's words get pasted, out: from the first quote mark to the
 * last one (to the end when it is never closed), "> " lines, and what follows a
 * name and a colon.
 */
export function dropQuotes(input: string): string {
  let out = input.replace(/^[ \t]*>[^\n]*/gm, "[quoted]");
  const open = out.search(/["“”„«»「」『』‘]|(?:^|[\s(,:])'/);
  if (open >= 0) {
    const last = Math.max(...["\"", "”", "“", "»", "」", "』", "’", "'"].map((c) => out.lastIndexOf(c)));
    out = `${out.slice(0, open)} [quoted] ${last > open + 1 ? out.slice(last + 1) : ""}`;
  }
  return out
    .split("\n")
    .map((line) => {
      const at = line.search(/[:：](?!\d|\/\/)/);
      if (at <= 0) return line;
      const word = line.slice(0, at).trim().split(/[\s,;.!?]+/).pop() ?? "";
      return LABEL.test(word) ? line : `${line.slice(0, at).slice(0, -word.length || undefined)}[quoted]`;
    })
    .join("\n");
}

/** The pieces of a text long enough to be somebody's message, for FindCustomerText. */
export function sentences(input: string): string[] {
  const long = (x: string) => x.length >= 12 || (x.match(/\p{Script=Han}/gu) ?? []).length >= 5;
  return [...new Set(input.split(/[\n.!?。！？;；|,，]+/).map((x) => x.trim()).filter(long))].slice(0, 40);
}

/** Ordinary words that are also some contact's saved name ("Sales", "Today"): left alone. */
const COMMON = new Set("sales today service delivery customer customers admin test office shop showroom driver order orders payment payments chat chats reply replies open closed waiting new old week month total the and for not how why what when who my me you no yes".split(" "));

/** Customers' names and messages found in a text, out. */
export function dropFound(input: string, found: CustomerText): string {
  let out = input;
  for (const m of [...found.messages].sort((a, b) => b.length - a.length)) out = out.split(m).join("[customer message]");
  const names = found.names.map((x) => x.normalize("NFKC").trim()).filter((x) => x.length >= 2 && !COMMON.has(x.toLowerCase()));
  for (const n of names.sort((a, b) => b.length - a.length)) {
    const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // A name in letters is a whole word ("Ali", not "quality"); Chinese has no spaces to go by.
    out = out.replace(new RegExp(/\p{Script=Han}/u.test(n) ? esc : `(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, "giu"), "[customer]");
  }
  return out;
}

/**
 * A reported number: digits with RM, % or a unit, or "none". Anything else is
 * refused, so a name, a phone number or somebody's words cannot come in this way.
 */
export function reportedNumber(input: unknown): string | null {
  const v = String(typeof input === "string" || typeof input === "number" ? input : "").normalize("NFKC").replace(/\s+/g, " ").trim();
  if (/^(?:none|nil|zero|blank|empty|kosong|tiada|没有|无|空)$/i.test(v)) return v.toLowerCase();
  const m = /^(?:rm|myr)?\s?-?(\d{1,3}(?:,\d{3})+|\d{1,9})(?:\.\d{1,4})?\s?(?:%|s|sec|seconds?|m|min|mins|minutes?|h|hrs?|hours?|d|days?|chats?|messages?|customers?|contacts?|orders?|payments?)?$/i.exec(v);
  return m && !/^0\d/.test(m[1]) ? v : null;
}

/**
 * The reason mcp_calls keeps for a refused call: the tool's own note, else the sentence the person was told, without
 * contact details, figures or quoted values (a name somebody typed); field names stay.
 */
export function noteOrRefusal(note: string, ok: boolean, reply: { type: string; text?: string } | undefined): string {
  if (note || ok) return note;
  const answered = reply?.text ?? "";
  let said: unknown = answered;
  try {
    const v = JSON.parse(answered) as { refused?: unknown; error?: unknown; message?: unknown } | null;
    said = v?.refused ?? v?.error ?? v?.message ?? answered;
  } catch {
    said = answered;
  }
  return redactQuestion(said).replace(/"([^"]*)"/g, (whole, v: string) => (/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(v) ? whole : '"[value]"')).slice(0, 160);
}

/** The kind of failure a call ended in, for mcp_calls.error_class; null when it answered. */
export function errorClassOf(status: number, ok: boolean, note = ""): string | null {
  if (note === "no-guide") return "no_guide";
  if (ok && status < 400) return null;
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "stale";
  if (status === 501) return "not_configured";
  if (status >= 500) return "tool_error";
  if (status >= 400) return "bad_request";
  return "error";
}

/** The MCP client's name/version as the request's User-Agent gives it: printable ASCII, at most 80 characters. */
export function clientVersionOf(userAgent: string | null | undefined): string | null {
  const v = (userAgent ?? "").replace(/[^\x20-\x7E]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return v || null;
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The Malaysia (UTC+8) calendar day of `now`, YYYY-MM-DD. */
export function myDay(now: Date): string {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

/** sha256(call_id or question | person | Malaysia day): the same report twice a day is one ticket. */
export async function idempotencyKey(callIdOrQuestion: string, personId: string, now: Date): Promise<string> {
  const what = callIdOrQuestion.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  return sha256Hex(`${what}|${personId}|${myDay(now)}`);
}

/** The person filing, from the session. `reporterId` is what the hub keys "my requests" on in this system. */
export type Reporter = { id: string; reporterId: string; name: string; email: string; company: string; department?: string | null };
export type HubConfig = { base: string; key: string };
export type FeedbackRow = {
  id: string;
  callId: string | null;
  kind: "wrong_number";
  metricId: string | null;
  mcpValue: string;
  staffValue: string;
  staffId: string;
  idempotencyKey: string;
  hubTicketCode: string | null;
  status: "sending" | "filed" | "hub_not_configured" | "hub_failed";
  questionRedacted: string;
};
export type Reservation = { kind: "ok" } | { kind: "duplicate"; hubTicketCode: string } | { kind: "busy" } | { kind: "limit" };
export type FeedbackStore = {
  /**
   * Write the row as "sending", unless this report was already filed, is being
   * filed, or the person has filed `perDay` in 24 hours. One person at a time, so
   * parallel calls cannot pass the limit together.
   */
  reserve(row: FeedbackRow, perDay: number): Promise<Reservation>;
  finish(id: string, status: FeedbackRow["status"], hubTicketCode: string | null): Promise<void>;
  findCustomerText: FindCustomerText;
};
export type WrongAnswerDeps = {
  reporter: Reporter;
  hub: HubConfig | null;
  store: FeedbackStore;
  fetch: typeof fetch;
  now: Date;
  mcpVersion: string;
  newId: () => string;
  /** The metric's definition text, when this system has one for the id. */
  metricDefinition?: (id: string) => string | null;
  /** A figure or tool this connector knows by that name; any other metric_id is dropped, never kept. */
  knownMetric: (id: string) => boolean;
};
export type WrongAnswerOutcome = {
  ok: boolean;
  status: number;
  text: string;
  structured?: Record<string, unknown>;
  /** mcp_calls fields: never a value, never the note. */
  note: string;
  target: string;
  questionRedacted: string;
  metricIds: string[] | null;
};

const str = (v: unknown, max: number): string => (typeof v === "string" || typeof v === "number" ? String(v).trim().slice(0, max) : "");
/** Header values the Workers runtime accepts: printable ASCII only. A name in another script goes in the body (reporter_name) instead. */
const headerValue = (v: string | null | undefined): string | null => {
  const t = (v ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
  return t && /^[\x20-\x7E]+$/.test(t) ? t : null;
};

/** The hub request for one report: headers and JSON body. Exported for the smoke test. */
export function buildHubRequest(
  hub: HubConfig,
  reporter: Reporter,
  r: { question: string; callId: string | null; metricId: string | null; definition: string | null; mcpValue: string; staffValue: string; note: string; key: string; mcpVersion: string; at: string },
): { url: string; init: RequestInit & { headers: Record<string, string> } } {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${hub.key}`,
    "Content-Type": "application/json",
    "X-Reporter-Id": reporter.reporterId,
  };
  const person: [string, string | null | undefined][] = [
    ["X-Person-Name", reporter.name],
    ["X-Person-Email", reporter.email],
    ["X-Person-Company", reporter.company],
    ["X-Person-Department", reporter.department],
  ];
  for (const [h, v] of person) {
    const ok = headerValue(v);
    if (ok) headers[h] = ok;
  }
  const what = r.metricId ? `"${r.metricId}"` : "a number";
  const meta = {
    system: WRONG_ANSWER.system,
    question: r.question,
    call_id: r.callId,
    mcp_version: r.mcpVersion,
    metric_id: r.metricId,
    metric_definition: r.definition,
    mcp_value: r.mcpValue,
    staff_value: r.staffValue,
    staff_id: reporter.id,
    reported_at: r.at,
  };
  const description = [
    `A staff member says the AI Connector's answer is wrong in ${WRONG_ANSWER.systemName}.`,
    `Question: ${r.question}`,
    `AI's number: ${r.mcpValue}`,
    `Staff's number: ${r.staffValue}`,
    r.metricId ? `Metric: ${r.metricId}${r.definition ? ` (${r.definition})` : ""}` : "",
    r.callId ? `MCP call: ${r.callId}` : "",
    r.note ? `Note: ${r.note}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const body = {
    title: `AI answer disagrees with staff: ${what} (${WRONG_ANSWER.systemName})`.slice(0, 200),
    description: description.slice(0, 10_000),
    type: WRONG_ANSWER.ticketType,
    priority: WRONG_ANSWER.ticketPriority,
    module: WRONG_ANSWER.module,
    app_version: `mcp ${r.mcpVersion}`.slice(0, 60),
    reporter_name: (reporter.name || reporter.email || reporter.reporterId).slice(0, 120),
    ...(reporter.email ? { reporter_email: reporter.email } : {}),
    ...(reporter.department ? { reporter_department: reporter.department } : {}),
    source_kind: WRONG_ANSWER.sourceKind,
    idempotency_key: r.key,
    meta,
  };
  return { url: `${hub.base.replace(/\/+$/, "")}/api/v1/sys/tickets`, init: { method: "POST", headers, body: JSON.stringify(body) } };
}

export const WRONG_ANSWER_TOOL = {
  name: "report_wrong_answer",
  title: "Report a wrong AI answer to IT",
  description:
    `Use when a staff member says a number they can see in ${WRONG_ANSWER.systemName} disagrees with the number the AI gave. It files one IT Support ticket (type bug) with the question, the AI's number and the staff member's number, so IT can check the definition or fix the tool. It changes no business data and needs no confirmation; the reporter is the signed-in person. Say what was counted, never a customer's name or message (they are taken out before anything is kept or sent). Pass call_id and metric_id when you know them. The same report twice in a day returns the ticket already filed. At most ${WRONG_ANSWER.perDay} reports a person a day.`,
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "What was counted: the figure, page and dates. Never a customer's name, phone number or message; those are taken out" },
      call_id: { type: "string", description: "The id of the tool call that gave the number, if known" },
      metric_id: { type: "string", description: "The tool the number came from (e.g. inbox_overview) or its glossary term, if known" },
      mcp_value: { type: "string", description: "The number the AI gave" },
      staff_value: { type: "string", description: "The number the staff member sees in the app" },
      note: { type: "string", description: "Where the staff member sees their number (page, filter, date range), optional" },
    },
    required: ["question", "mcp_value", "staff_value"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const fail = (status: number, text: string, note: string, questionRedacted = "", metricIds: string[] | null = null): WrongAnswerOutcome => ({
  ok: false,
  status,
  text,
  note,
  target: WRONG_ANSWER_TOOL.name,
  questionRedacted,
  metricIds,
});

/** Run report_wrong_answer for the signed-in person. Never throws on a hub failure. */
export async function reportWrongAnswer(deps: WrongAnswerDeps, args: Record<string, unknown>): Promise<WrongAnswerOutcome> {
  // Everything that decides the answer is read from what was typed, never from
  // what the database recognised in it, so the answer cannot tell anybody
  // whether a customer or a message exists.
  const mcpValue = reportedNumber(args.mcp_value);
  const staffValue = reportedNumber(args.staff_value);
  const rawQuestion = str(args.question, TEXT_MAX);
  const rawNote = str(args.note, TEXT_MAX);
  const rawCall = str(args.call_id, ID_MAX);
  const rawMetric = str(args.metric_id, ID_MAX);
  const callId = /^mcpl_[A-Za-z0-9_-]{10,40}$/.test(rawCall) ? rawCall : null;
  const metricId = rawMetric && deps.knownMetric(rawMetric) ? rawMetric : null;
  const metricIds = metricId ? [metricId] : null;
  if (!rawQuestion || !str(args.mcp_value, 1) || !str(args.staff_value, 1)) {
    return fail(400, "Give the question, the AI's number (mcp_value) and the number the staff member sees (staff_value).", "missing fields", "", metricIds);
  }
  if (!mcpValue || !staffValue) {
    return fail(400, 'mcp_value and staff_value are the two numbers that disagree: digits, with RM, % or a unit if there is one (RM 1,200.50, 35, 12 min), or "none".', "not a number", "", metricIds);
  }

  const me = deps.reporter;
  const question = (await cleanQuestion(rawQuestion, deps.store.findCustomerText)) || "[not kept: it was a customer's text]";
  const note = await cleanQuestion(rawNote, deps.store.findCustomerText);
  const questionRedacted = redactQuestion(question);
  const key = await idempotencyKey(callId ?? `${rawQuestion}|${rawMetric}|${mcpValue}|${staffValue}`, me.id, deps.now);
  const id = deps.newId();
  const held = await deps.store.reserve(
    { id, callId, kind: "wrong_number", metricId, mcpValue, staffValue, staffId: me.id, idempotencyKey: key, hubTicketCode: null, status: "sending", questionRedacted },
    WRONG_ANSWER.perDay,
  );
  if (held.kind === "duplicate") {
    return {
      ok: true,
      status: 200,
      text: `Already reported today as IT ticket ${held.hubTicketCode}. Nothing new was filed.`,
      structured: { ticket: held.hubTicketCode, duplicate: true },
      note: "duplicate",
      target: `${WRONG_ANSWER_TOOL.name} ${held.hubTicketCode}`,
      questionRedacted,
      metricIds,
    };
  }
  if (held.kind === "busy") return fail(409, "This report is being filed right now. Ask again in a minute to get its ticket number.", "in progress", questionRedacted, metricIds);
  if (held.kind === "limit") {
    return fail(429, `You have filed ${WRONG_ANSWER.perDay} wrong-answer reports in the last 24 hours, the limit. Tell IT directly, or try again tomorrow.`, "rate limited", questionRedacted, metricIds);
  }

  if (!deps.hub) {
    await deps.store.finish(id, "hub_not_configured", null);
    return fail(
      501,
      `Not filed: IT must set the hub key (IT_HUB_API_KEY) for ${WRONG_ANSWER.systemName} before wrong-answer reports can reach IT Support. The attempt was logged. Until then, tell IT directly: the question, the AI's number (${mcpValue}) and the number you see (${staffValue}).`,
      "hub key missing",
      questionRedacted,
      metricIds,
    );
  }

  const definition = metricId ? (deps.metricDefinition?.(metricId) ?? null) : null;
  const req = buildHubRequest(deps.hub, me, { question, callId, metricId, definition, mcpValue, staffValue, note, key, mcpVersion: deps.mcpVersion, at: deps.now.toISOString() });
  let code = "";
  let hubStatus = 0;
  try {
    const res = await deps.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(20_000) });
    hubStatus = res.status;
    const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
    if (res.ok && typeof body?.code === "string") code = body.code.slice(0, 40);
  } catch (e) {
    console.warn("[mcp] report_wrong_answer: hub unreachable:", scrubSecrets(e instanceof Error ? e.message : String(e), 200));
  }
  if (!code) {
    await deps.store.finish(id, "hub_failed", null);
    return fail(502, "IT Support could not be reached, so the report was not filed. Try again in a few minutes (the same report will not be filed twice).", `hub failed${hubStatus ? ` ${hubStatus}` : ""}`, questionRedacted, metricIds);
  }
  // The ticket exists: a failed note of it here must not be told as a failed report.
  await deps.store.finish(id, "filed", code).catch((e) => console.warn(`[mcp] report_wrong_answer: ${code} filed, not noted:`, scrubSecrets(e instanceof Error ? e.message : String(e), 200)));
  return {
    ok: true,
    status: 200,
    text: `Filed as IT ticket ${code}. IT will check the number; the person can follow it under IT Support → My requests.`,
    structured: { ticket: code, duplicate: hubStatus === 200 },
    note: "filed",
    target: `${WRONG_ANSWER_TOOL.name} ${code}`,
    questionRedacted,
    metricIds,
  };
}
