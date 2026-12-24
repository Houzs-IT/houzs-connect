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
const VALUE_MAX = 120;
const NOTE_MAX = 300;
const ID_MAX = 80;
const SAFE_ID = /^[A-Za-z0-9_.:\-]{1,80}$/;

const DATE = /^\d{4}-\d{1,2}-\d{1,2}$/;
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
    .replace(/\+?\d[\d\s-]{5,}\d/g, (m) => (DATE.test(m.trim()) ? m : "[number]"))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * A reported number (mcp_value / staff_value): the digits stay (they are the
 * point of the report), but tokens, emails, IC numbers and any run of 12+
 * digits (a card or bank account, never an amount) are scrubbed.
 */
export function scrubValue(input: unknown, max = VALUE_MAX): string {
  return scrubTokens(input)
    .replace(/\b\d{6}-\d{2}-\d{4}\b/g, "[ic]")
    .replace(/\d(?:[\s-]?\d){11,}/g, "[number]")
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

/**
 * The tools whose text is a question about using the app. Only these are logged:
 * a search text is mostly a customer's name, and a pasted text or a reply can be
 * a customer's own words.
 */
const QUESTION_ARG: Record<string, string> = { how_to: "question", glossary: "term", where_is: "thing", module_overview: "module" };

/** The logged question of a tool call, redacted; "" for every other tool. */
export function questionOf(tool: string, args: Record<string, unknown>): string {
  const v = QUESTION_ARG[tool] ? args[QUESTION_ARG[tool]] : null;
  return typeof v === "string" ? redactQuestion(dropQuotes(v)) : "";
}

/** Quoted passages, "> " lines and chat lines ("Ali: hello") out: that is where a customer's words get pasted. */
export function dropQuotes(input: string): string {
  return input
    .normalize("NFKC")
    .replace(/^\s*>.*$/gm, "[quoted]")
    .replace(/["“”„«»「『][^"“”„«»」』]{3,}["“”„«»」』]/g, "[quoted]")
    .replace(/(^|[\s(,:])['‘][^'‘’]{3,}['’](?=$|[\s),.?!:;])/g, "$1[quoted]")
    .replace(/^\s*(?:\[[^\]]*\]\s*)?[^:\n]{1,40}:[ \t]+\S.*$/gm, (line, at: number, all: string) => (/\n/.test(all.trim()) ? "[quoted]" : line));
}

/** The pieces of a text long enough to be somebody's message, for CustomerText.find. */
export function sentences(input: string): string[] {
  return [...new Set(input.split(/[\n.!?。！？;；|]+/).map((x) => x.trim()).filter((x) => x.length >= 12))].slice(0, 12);
}

/** Customers' names and messages found in a text, out. */
export function dropFound(input: string, found: { names: string[]; messages: string[] }): string {
  let out = input;
  for (const m of [...found.messages].sort((a, b) => b.length - a.length)) out = out.split(m).join("[customer message]");
  for (const n of [...found.names].map((x) => x.trim()).filter((x) => x.length >= 2).sort((a, b) => b.length - a.length)) {
    const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // A name in letters is a whole word ("Ali", not "quality"); Chinese has no spaces to go by.
    out = out.replace(new RegExp(/\p{Script=Han}/u.test(n) ? esc : `(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, "giu"), "[customer]");
  }
  return out;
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
  status: "filed" | "hub_not_configured" | "hub_failed";
  questionRedacted: string;
};
export type FeedbackStore = {
  /** Reports this person filed (any status) in the last 24 hours. */
  countRecent(staffId: string): Promise<number>;
  /** An earlier report with this key that reached the hub. */
  findFiled(key: string): Promise<{ hubTicketCode: string } | null>;
  insert(row: FeedbackRow): Promise<void>;
  /** Which customers' names, and which of these sentences from customers' chats, are in this text. */
  findCustomerText(text: string, sentences: string[]): Promise<{ names: string[]; messages: string[] }>;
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
      metric_id: { type: "string", description: "The metric or figure name, e.g. the field the number came from, if known" },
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
  // Nothing a customer wrote, and no customer's name, is kept or sent: quotes go, then whatever the database recognises.
  const raw = [str(args.question, 2000), str(args.mcp_value, VALUE_MAX), str(args.staff_value, VALUE_MAX), str(args.note, NOTE_MAX)].map(dropQuotes);
  const found = raw.some(Boolean) ? await deps.store.findCustomerText(raw.join("\n"), sentences(raw.join("\n"))) : { names: [], messages: [] };
  const [q0, mcp0, staff0, note0] = raw.map((x) => dropFound(x, found));
  const question = scrubSecrets(q0);
  const mcpValue = scrubValue(mcp0);
  const staffValue = scrubValue(staff0);
  const note = scrubSecrets(note0, NOTE_MAX);
  const rawCall = str(args.call_id, ID_MAX);
  const rawMetric = str(args.metric_id, ID_MAX);
  const callId = SAFE_ID.test(rawCall) ? rawCall : null;
  const metricId = SAFE_ID.test(rawMetric) ? rawMetric : null;
  const questionRedacted = redactQuestion(question);
  const metricIds = metricId ? [metricId] : null;
  if (!question || !mcpValue || !staffValue) {
    return fail(400, "Give the question, the AI's number (mcp_value) and the number the staff member sees (staff_value).", "missing fields", questionRedacted, metricIds);
  }
  if (![mcpValue, staffValue].every((v) => /\d/.test(v) || /^(none|nil|zero|blank|empty|kosong|tiada|没有|无|空)$/i.test(v))) {
    return fail(400, "mcp_value and staff_value are the two numbers that disagree, as numbers (or \"none\").", "not a number", questionRedacted, metricIds);
  }

  const me = deps.reporter;
  const key = await idempotencyKey(callId ?? question, me.id, deps.now);
  const earlier = await deps.store.findFiled(key);
  if (earlier) {
    return {
      ok: true,
      status: 200,
      text: `Already reported today as IT ticket ${earlier.hubTicketCode}. Nothing new was filed.`,
      structured: { ticket: earlier.hubTicketCode, duplicate: true },
      note: "duplicate",
      target: `${WRONG_ANSWER_TOOL.name} ${earlier.hubTicketCode}`,
      questionRedacted,
      metricIds,
    };
  }
  if ((await deps.store.countRecent(me.id)) >= WRONG_ANSWER.perDay) {
    return fail(429, `You have filed ${WRONG_ANSWER.perDay} wrong-answer reports in the last 24 hours, the limit. Tell IT directly, or try again tomorrow.`, "rate limited", questionRedacted, metricIds);
  }

  const row = (status: FeedbackRow["status"], hubTicketCode: string | null): FeedbackRow => ({
    id: deps.newId(),
    callId,
    kind: "wrong_number",
    metricId,
    mcpValue,
    staffValue,
    staffId: me.id,
    idempotencyKey: key,
    hubTicketCode,
    status,
    questionRedacted,
  });

  if (!deps.hub) {
    await deps.store.insert(row("hub_not_configured", null));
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
    await deps.store.insert(row("hub_failed", null));
    return fail(502, "IT Support could not be reached, so the report was not filed. Try again in a few minutes (the same report will not be filed twice).", `hub failed${hubStatus ? ` ${hubStatus}` : ""}`, questionRedacted, metricIds);
  }
  await deps.store.insert(row("filed", code));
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
