import { getCloudflareContext } from "@opennextjs/cloudflare";
import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { ensureAiUsage } from "@/db/ensure-ai-usage";
import { rawFetch } from "@/lib/raw-fetch";

/*
  What each call to Claude used, one row per request in connect.ai_usage
  (migration 0049), so a company can be billed for its own. Give the client
  recordedFetch() as its fetch and every request it sends is recorded, its
  retries and failures too. scripts/smoke-ai-usage.mjs fails on a client
  without it.

  Tokens only: never what was written or read, a name or a phone number. The
  row is written beside the answer, never before it, and a row that cannot be
  written is a log line, never the caller's error.
*/

/** What the call was for. */
export type AiFeature = "agent_reply" | "receipt_read" | "connection_test";

/** The company the call was for; a contact stands for its company and is not stored itself. */
export type Whose = { companyId: string | null } | { contactId: string };

export type AiUse = { feature: AiFeature; model: string; whose: Whose };

type Used = { model: string; input: number; output: number; cacheRead: number; write5m: number; write1h: number; error: string | null };

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
/** A short name such as "rate_limit_error"; anything that is not one could carry text, so it is not kept. */
const word = (v: unknown): string | null => (typeof v === "string" && /^[\w.-]{1,60}$/.test(v) ? v : null);

/** The usage block of Claude's answer, or the error's type. Exported for the smoke test. */
export function usedIn(answer: unknown, model: string): Used {
  const a = (answer ?? {}) as { model?: unknown; usage?: Record<string, unknown> | null; error?: { type?: unknown } | null };
  const u = a.usage ?? {};
  const split = u.cache_creation as { ephemeral_5m_input_tokens?: unknown; ephemeral_1h_input_tokens?: unknown } | null | undefined;
  const written = count(u.cache_creation_input_tokens);
  const write1h = count(split?.ephemeral_1h_input_tokens);
  return {
    model: word(a.model) ?? model,
    input: count(u.input_tokens),
    output: count(u.output_tokens),
    cacheRead: count(u.cache_read_input_tokens),
    // No split given: 5 minutes is what Claude does unless asked otherwise.
    write5m: split ? count(split.ephemeral_5m_input_tokens) : written,
    write1h,
    error: word(a.error?.type),
  };
}

async function write(use: AiUse, used: Used, ok: boolean, status: number | null): Promise<void> {
  const db = getDb();
  await ensureAiUsage(db);
  const company = "contactId" in use.whose
    ? sql`(select company_id from "connect"."contact" where id = ${use.whose.contactId})`
    : sql`${use.whose.companyId}::text`;
  await db.execute(sql`
    insert into "connect"."ai_usage" (company_id, feature, model, input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, ok, http_status, error)
    values (${company}, ${use.feature}, ${used.model}, ${used.input}, ${used.output}, ${used.cacheRead}, ${used.write5m}, ${used.write1h}, ${ok}, ${status}, ${used.error})
  `);
}

async function record(use: AiUse, res: Response | null, thrown: unknown): Promise<void> {
  try {
    if (!res) {
      // Timed out or never got through: Claude told us no tokens.
      await write(use, { ...usedIn(null, use.model), error: word((thrown as Error)?.name) ?? "error" }, false, null);
      return;
    }
    const answer = await res.json().catch(() => null);
    const used = usedIn(answer, use.model);
    if (res.ok && !(answer as { usage?: unknown } | null)?.usage) used.error = "no_usage_in_answer";
    await write(use, used, res.ok, res.status);
  } catch (e) {
    console.error("AI_USAGE_NOT_RECORDED", use.feature, (e as Error)?.message ?? String(e));
  }
}

/** Let the row finish after the response; outside the Worker runtime it is simply not waited for. */
function beside(job: Promise<void>): void {
  try {
    getCloudflareContext().ctx.waitUntil(job);
  } catch {
    /* no request context: `job` never rejects */
  }
}

/** The fetch to give the Claude client. */
export function recordedFetch(use: AiUse, send: typeof fetch = rawFetch()): typeof fetch {
  return async (input, init) => {
    let res: Response;
    try {
      res = await send(input, init);
    } catch (e) {
      beside(record(use, null, e));
      throw e;
    }
    beside(record(use, res.clone(), null));
    return res;
  };
}
