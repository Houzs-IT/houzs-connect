import type { FlowNode } from "./types";
import { interpolate, interpolateBody, type VarContext } from "./vars";
import { rawFetch } from "@/lib/raw-fetch";

/**
 * Outbound HTTP for the `call_rest_api` node.
 *
 * The owner's migrated Seampify flows use this node to POST into Google Apps
 * Script `/exec` endpoints, which is how rows land in their "HC Delivery
 * Updated" Sheet. Those endpoints are third-party and can be slow, redirected,
 * or simply down — so this helper is built to be *unable* to break a run:
 * every failure path (bad URL, DNS, refused, timeout, non-2xx, unreadable
 * body) resolves to a result object. It never throws, and the caller always
 * continues to the next node. A missed Sheet write must not kill a customer
 * conversation.
 */

/** A hung endpoint must never wedge a run; Workers also cap request lifetime. */
export const REST_TIMEOUT_MS = 10_000;
/** Run logs are stored on the AutomationRun row — keep response bodies bounded. */
export const REST_LOG_SNIPPET_CHARS = 500;
/** Contact attributes are JSON columns rendered in the UI — bound them too. */
export const REST_SAVE_MAX_CHARS = 2_000;

/**
 * Worker secrets a header value may name as `{secret:NAME}`. Only these names
 * resolve — a flow is operator-editable JSON and must not be able to read an
 * arbitrary env var into an outbound request. Each one is documented in
 * cloudflare-env.d.ts.
 */
export const REST_HEADER_SECRETS = ["ERP_CALLBACK_KEY"] as const;
export type RestHeaderSecret = (typeof REST_HEADER_SECRETS)[number];
/** A secret's value; null = this flow may not use it (secretsForCompany), reported as refused. */
export type RestSecrets = Partial<Record<RestHeaderSecret, string | null | undefined>>;

/**
 * Where each secret may go (security audit 2026-12-15, CN-02). A flow is
 * editable by any company admin, so before this a `{secret:ERP_CALLBACK_KEY}`
 * header on a node pointed at any URL sent the ERP's chat-callback key there.
 * Now a secret resolves only on an https request to its own endpoint; anywhere
 * else it is left out (the header is sent empty) and reported as refusedSecrets.
 */
export const SECRET_TARGETS: Record<RestHeaderSecret, { host: string; path: string }[]> = {
  // The ERP's CHAT_CALLBACK_KEY, checked by its /api/chat-callback (Houzs-ERP backend/src/index.ts).
  ERP_CALLBACK_KEY: [{ host: "erp.houzscentury.com", path: "/api/chat-callback" }],
};

/**
 * Which companies' flows may use each secret at all (independent review of
 * #277). ERP_CALLBACK_KEY is the Houzs ERP's: its /api/chat-callback writes
 * Houzs ERP records, so only a flow of a company the Houzs ERP holds (Houzs
 * Century, 2990's Home) may send it. Another company's flow gets the header
 * empty and the secret listed in refusedSecrets, like a wrong address.
 */
export const SECRET_COMPANIES: Record<RestHeaderSecret, readonly string[]> = {
  ERP_CALLBACK_KEY: ["HOUZS", "2990"],
};

/** The secrets a flow of the company with this code may resolve; the others are null (refused). */
export function secretsForCompany(code: string | null | undefined, all: RestSecrets): RestSecrets {
  const c = (code ?? "").trim().toUpperCase();
  const out: RestSecrets = {};
  for (const name of REST_HEADER_SECRETS) out[name] = c && SECRET_COMPANIES[name].includes(c) ? all[name] : null;
  return out;
}

export function secretAllowedFor(name: RestHeaderSecret, url: URL): boolean {
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
  const host = url.hostname.toLowerCase();
  const path = url.pathname.replace(/\/+$/, "");
  return SECRET_TARGETS[name].some((t) => t.host === host && (path === t.path || path.startsWith(`${t.path}/`)));
}

/**
 * The hosts a call_rest_api node may reach (CN-02: it was an open SSRF from the
 * Worker). The ERP. More can be added per Worker with the
 * REST_API_ALLOWED_HOSTS var, comma-separated: a host name, or a host with the
 * exact path. A private or internal address is refused even when listed.
 */
export const REST_ALLOWED_HOSTS = ["erp.houzscentury.com"] as const;

/**
 * Google Apps Script: anyone can publish a script on this host, so the host name
 * alone says nothing. Only a script listed with its full path is reachable, and
 * the host it answers from only as the redirect of such a call.
 */
const SCRIPT_HOST = "script.google.com";
const SCRIPT_ANSWER_HOST = "script.googleusercontent.com";

export interface RestPolicy {
  /** Exact host names (lower case) a call may reach. */
  allowedHosts: readonly string[];
  /** Exact addresses (`host/path`, https) a call may reach on a host that is not listed whole. */
  allowedUrls?: readonly string[];
  /** Tests only (loopback servers): let private addresses through when listed. Never set by the engine. */
  allowPrivate?: boolean;
}

/** The Worker's policy: the built-in hosts plus REST_API_ALLOWED_HOSTS. */
export function restPolicy(extraHosts?: string | null): RestPolicy {
  const entries = (extraHosts ?? "").split(",").map((h) => h.trim());
  const hosts = entries.map((h) => h.toLowerCase()).filter((h) => /^[a-z0-9.-]+$/.test(h) && h.includes(".") && h !== SCRIPT_HOST && h !== SCRIPT_ANSWER_HOST);
  const allowedUrls = entries.flatMap((h) => {
    const m = /^([A-Za-z0-9.-]+\.[A-Za-z0-9-]+)(\/[A-Za-z0-9._~/-]+)$/.exec(h);
    return m ? [m[1].toLowerCase() + m[2]] : [];
  });
  return { allowedHosts: [...new Set([...REST_ALLOWED_HOSTS, ...hosts])], allowedUrls };
}

function ipv4Private(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true; // unreadable: refuse
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && p[2] === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/**
 * A private, loopback, link-local or internal address, as the URL parser
 * leaves the host name (it already turns 0x7f.1, 2130706433 and the like into
 * dotted IPv4). IPv6 literals are refused whole: none is a legitimate target.
 */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  if (h.startsWith("[") || h.includes(":")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return ipv4Private(h);
  if (h === "localhost" || !h.includes(".")) return true;
  return /\.(localhost|local|internal|intranet|lan|home|corp|arpa)$/.test(h);
}

/** Why a URL may not be requested under `policy`, or null. `from`: the (allowed) address that redirected here. */
export function restUrlRefusal(url: URL, policy: RestPolicy, from?: URL): string | null {
  if (url.protocol !== "http:" && url.protocol !== "https:") return `unsupported protocol ${url.protocol}`;
  if (url.username || url.password) return "credentials in the url are not allowed";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const listed =
    policy.allowedHosts.includes(host) ||
    (url.protocol === "https:" && !url.port && !!policy.allowedUrls?.includes(host + url.pathname)) ||
    (url.protocol === "https:" && host === SCRIPT_ANSWER_HOST && from?.hostname.toLowerCase() === SCRIPT_HOST);
  if (!listed) return `host ${host} is not on the allowed list${host === SCRIPT_HOST ? " (a script needs its own full address there)" : ""}`;
  if (isPrivateHost(host) && !policy.allowPrivate) return `host ${host} is a private or internal address`;
  return null;
}

const SECRET_REF = /\{secret:([A-Z0-9_]+)\}/g;

/**
 * Replace `{secret:NAME}` in a header value with the Worker secret of that
 * name — only when this request goes to that secret's own endpoint
 * (SECRET_TARGETS). Unknown or unset names resolve to "" and are reported as
 * missingSecrets; a secret refused for this URL resolves to "" and is reported
 * as refusedSecrets. Never applied to the URL or body: a secret belongs in a
 * header, and interpolating it into a logged body would write it into the run
 * log.
 */
function resolveSecrets(
  value: string,
  secrets: RestSecrets | undefined,
  target: URL,
  missing: Set<string>,
  refused: Set<string>,
  used: Set<string>
): string {
  return value.replace(SECRET_REF, (_m, name: string) => {
    const known = (REST_HEADER_SECRETS as readonly string[]).includes(name);
    if (known && (secrets?.[name as RestHeaderSecret] === null || !secretAllowedFor(name as RestHeaderSecret, target))) {
      refused.add(name);
      return "";
    }
    const v = known ? secrets?.[name as RestHeaderSecret] : undefined;
    if (!v) missing.add(name);
    else used.add(name);
    return v ?? "";
  });
}

/** A Worker Service Binding (`env.<NAME>.fetch`) to call instead of the network. */
export interface RestFetcher {
  fetch: (input: string | Request, init?: RequestInit) => Promise<Response>;
}

/**
 * Hosts whose calls go over a Service Binding instead of the public network,
 * keyed by hostname. The ERP's /api/* is a Workers ROUTE on a Pages origin on
 * the same zone as Connect; three live runs (2026-10-05) saw the plain fetch
 * answered "400, empty body" by something before the ERP worker (its live tail
 * never showed the request), with the runtime fetch AND the
 * global_fetch_strictly_public flag making no difference. A binding is a direct
 * Worker-to-Worker call on the account: no DNS, no zone routing, no edge in the
 * way. The URL is passed through unchanged, so the ERP's router still sees
 * https://erp.houzscentury.com/api/chat-callback.
 */
export type RestBindings = Record<string, RestFetcher | undefined>;

export interface RestCallResult {
  method: string;
  /** Interpolated URL, as actually requested (or attempted). */
  url: string;
  ok: boolean;
  /** HTTP status, or null when the request never produced a response. */
  status: number | null;
  /** Response text, capped for storage on a contact attribute. */
  text: string;
  /** Response text capped much harder, for the run log. */
  snippet: string;
  /** The body as sent, when there was one. For answer-retry.ts; never written to the run log. */
  sentBody?: string;
  /** Present only on failure: why the call did not succeed. */
  error?: string;
  /** `{secret:NAME}` header references that resolved to nothing. */
  missingSecrets?: string[];
  /** `{secret:NAME}` header references left out because this URL is not that secret's endpoint. */
  refusedSecrets?: string[];
  /** Present on a non-2xx: enough response headers to tell WHO answered —
   *  `cf-ray`/`server` mean Cloudflare's edge, `x-request-id` means the ERP
   *  worker itself. Never the request headers (they carry the secret). */
  responseHeaders?: Record<string, string>;
  /** "binding:<host>" when the call went over a Service Binding. */
  via?: string;
}

const DIAG_HEADERS = ["cf-ray", "server", "x-request-id", "content-type", "cf-cache-status"];
function diagHeaders(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of DIAG_HEADERS) {
    const v = res.headers.get(k);
    if (v) out[k] = v;
  }
  return out;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Headers may arrive as a JSON object (builder textarea), an already-parsed
 * object (imported graphs), or `Key: value` lines (what people actually type).
 * Values are interpolated so a flow can pass e.g. a token attribute.
 */
function parseHeaders(
  raw: unknown,
  ctx: VarContext,
  secrets: RestSecrets | undefined,
  target: URL,
  found: { missing: Set<string>; refused: Set<string>; used: Set<string> }
): Record<string, string> {
  const out: Record<string, string> = {};
  const value = (v: string) => resolveSecrets(interpolate(v, ctx), secrets, target, found.missing, found.refused, found.used);
  const take = (obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) {
      if (v == null) continue;
      out[k.trim()] = value(String(v));
    }
  };

  if (raw && typeof raw === "object") {
    take(raw as Record<string, unknown>);
    return out;
  }
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return out;

  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object") {
        take(parsed as Record<string, unknown>);
        return out;
      }
    } catch {
      // Fall through to line parsing rather than failing the whole call.
    }
  }
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    out[line.slice(0, idx).trim()] = value(line.slice(idx + 1).trim());
  }
  return out;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

/** Redirects followed by hand, each hop checked against the policy. */
export const REST_MAX_REDIRECTS = 5;

/**
 * Perform the node's HTTP call. `{variable}` / `{{variable}}` placeholders in
 * the URL, headers and body resolve against the same contact context the
 * message nodes use, so a flow can post ref numbers, dates and attributes.
 *
 * Only hosts on the policy's list, never a private address, every redirect hop
 * checked the same way, and a request that carries a secret never follows a
 * redirect (its headers would go to the next host). No policy = the built-in
 * list only.
 */
export async function callRestApi(
  data: NonNullable<FlowNode["data"]> | undefined,
  ctx: VarContext,
  opts?: {
    timeoutMs?: number;
    secrets?: RestSecrets;
    bindings?: RestBindings;
    policy?: RestPolicy;
    /** Sent as it is, in place of the step's own body: placeholders in it were filled when it was first sent. */
    exactBody?: string;
  }
): Promise<RestCallResult> {
  const d = data ?? {};
  const method = String(d.method ?? "POST").trim().toUpperCase() || "POST";
  const url = interpolate(String(d.url ?? ""), ctx);
  const base: RestCallResult = { method, url, ok: false, status: null, text: "", snippet: "" };
  const policy = opts?.policy ?? restPolicy();

  if (!url) return { ...base, error: "No web address is filled in for this step." };

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ...base, error: "invalid url" };
  }
  const refusal = restUrlRefusal(parsed, policy);
  if (refusal) return { ...base, error: refusal };

  const found = { missing: new Set<string>(), refused: new Set<string>(), used: new Set<string>() };
  const headers = parseHeaders(d.headers, ctx, opts?.secrets, parsed, found);
  const carriesSecret = found.used.size > 0;
  const rawBody = typeof d.body === "string" ? d.body : "";
  const body = opts?.exactBody ?? (rawBody ? interpolateBody(rawBody, ctx) : "");
  // GET/HEAD cannot carry a body; sending one makes fetch throw.
  const sendBody = body !== "" && method !== "GET" && method !== "HEAD";
  const notes = {
    ...(sendBody ? { sentBody: body } : {}),
    ...(found.missing.size ? { missingSecrets: [...found.missing] } : {}),
    ...(found.refused.size ? { refusedSecrets: [...found.refused] } : {}),
  };
  if (sendBody && !hasHeader(headers, "content-type")) {
    const looksJson = /^[[{]/.test(body.trim());
    headers["Content-Type"] = looksJson ? "application/json" : "text/plain;charset=UTF-8";
  }

  let via: { via?: string } = {};
  try {
    let hopUrl = parsed;
    let hopMethod = method;
    let hopBody: string | undefined = sendBody ? body : undefined;
    let hopHeaders = headers;
    const signal = AbortSignal.timeout(opts?.timeoutMs ?? REST_TIMEOUT_MS);
    for (let hop = 0; ; hop++) {
      // A Service Binding for this host wins over the network (see RestBindings).
      // Otherwise rawFetch, not fetch: Next's wrapper is one more thing between us
      // and the wire (see lib/raw-fetch.ts).
      const binding = opts?.bindings?.[hopUrl.hostname.toLowerCase()];
      via = binding ? { via: `binding:${hopUrl.hostname.toLowerCase()}` } : {};
      const doFetch = binding ? binding.fetch.bind(binding) : rawFetch();
      const res = await doFetch(hopUrl.toString(), { method: hopMethod, headers: hopHeaders, body: hopBody, signal, redirect: "manual" });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (location) {
        const fail = (error: string) => ({ ...base, ...notes, ...via, status: res.status, error, responseHeaders: diagHeaders(res) });
        if (carriesSecret) return fail(`redirect not followed: the request carried a secret (to ${location.slice(0, 200)})`);
        if (hop >= REST_MAX_REDIRECTS) return fail(`too many redirects`);
        let next: URL;
        try {
          next = new URL(location, hopUrl);
        } catch {
          return fail("redirect to an invalid url");
        }
        const why = restUrlRefusal(next, policy, hopUrl);
        if (why) return fail(`redirect refused: ${why}`);
        // 303, and 301/302 after a POST, continue as a GET without the body (what fetch does).
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && hopMethod !== "GET" && hopMethod !== "HEAD")) {
          hopMethod = "GET";
          hopBody = undefined;
          hopHeaders = Object.fromEntries(Object.entries(hopHeaders).filter(([k]) => k.toLowerCase() !== "content-type"));
        }
        hopUrl = next;
        continue;
      }
      let text = "";
      try {
        text = await res.text();
      } catch {
        // A truncated/unreadable body must not turn a 200 into a run failure.
        text = "";
      }
      const capped = truncate(text, REST_SAVE_MAX_CHARS);
      return {
        ...base,
        ...notes,
        ...via,
        ok: res.ok,
        status: res.status,
        text: capped,
        snippet: truncate(text, REST_LOG_SNIPPET_CHARS),
        ...(res.ok ? {} : { error: `The other system answered with an error (${res.status}).`, responseHeaders: diagHeaders(res) }),
      };
    }
  } catch (e) {
    const err = e as { name?: string; message?: string };
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      ...base,
      ...notes,
      ...via,
      error: timedOut
        ? "The other system did not answer in time."
        : truncate(err?.message ?? String(e), REST_LOG_SNIPPET_CHARS),
    };
  }
}
