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

/**
 * What a scheduled job failed with, for System Logs and the IT Hub. A failed query keeps its statement,
 * loses its values, and says first what the database driver answered (its code only): without that a
 * dropped connection and a broken query read the same.
 */
export function tickError(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  if (!text.startsWith("Failed query:")) return text;
  const code = ((e as Error).cause as { code?: unknown } | undefined)?.code;
  return `${typeof code === "string" ? code : "no code"}: ${errorForLog(e)}`;
}
