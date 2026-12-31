/**
 * An error for the logs, without what the person or the customer wrote. A failed
 * query's message carries every value of the row ("params: …"), so a message's
 * own words would land in the logs: the statement is kept, the values are not.
 * A programming error names code, never data. Anything else only says its kind.
 */
export function errorForLog(e: unknown): string {
  const kind = e instanceof Error ? e.name : "Error";
  const text = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  if (text.startsWith("Failed query:")) return text.split(/\r?\nparams:/)[0].slice(0, 600);
  if (/^(Cannot (read|set) propert|[\w.$]+ is not (a function|defined|iterable)|No binding for )/.test(text)) return `${kind}: ${text.slice(0, 200)}`;
  return `${kind} (its text is not logged: it can carry what was written)`;
}

// Connection failures that can arrive without a code. Only these words of ours reach the log, never the error's.
const KNOWN_CONNECTION_FAILURES = [
  "Network connection lost",
  "Connection terminated",
  "Stream was cancelled",
  "Too many subrequests",
  "Cannot perform I/O on behalf of a different request",
];

/** For a cause with no code: a phrase from the list above, or else the kind of error it was. */
function causeHint(cause: unknown): string {
  if (!(cause instanceof Error)) return "";
  const known = KNOWN_CONNECTION_FAILURES.find((k) => cause.message.includes(k));
  const hint = known ?? (/^[A-Za-z]{1,40}$/.test(cause.name) ? cause.name : "");
  return hint ? ` (${hint})` : "";
}

/**
 * What a scheduled job failed with, for System Logs and the IT Hub. A failed query keeps its statement,
 * loses its values, and says first what the database driver answered (its code, or else a safe hint):
 * without that a dropped connection and a broken query read the same.
 */
export function tickError(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  if (!text.startsWith("Failed query:")) return text;
  const cause = (e as Error).cause;
  const code = (cause as { code?: unknown } | undefined)?.code;
  return `${typeof code === "string" ? code : `no code${causeHint(cause)}`}: ${errorForLog(e)}`;
}
