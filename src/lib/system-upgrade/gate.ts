// The outermost door of Connect (edge/worker.js), in front of Next.js: while the maintenance
// switch is on, nothing behind it runs. Pages, server actions, API routes, the scheduler and
// the AI connector all come through here, on every address of this Worker.

import { CORS_HEADERS } from "../mcp/core";
import { NOTICE_PAGE_HEADERS, REFUSED_WORDS, TESTER_COOKIE, TESTER_HEADER, UPGRADE_HEADER, UPGRADE_STATUS_PATH, noticePage } from "./notice";
import { HELD_PATH, SIGN_OUT_PATH, boxHasDeliveries, callKind, holdCall, holdDelivery, holdSignOut, readiness, type HeldEnv } from "./held";
import { SAVE_TRUSTS_MS, announced, upgradeCode, upgradeStatus, type KeepAlive, type UpgradeStatus } from "./state";

const isRead = (r: Request) => r.method === "GET" || r.method === "HEAD";

/** Answered as always: they use no data, or exist to say how the system is. */
function alwaysOpen(request: Request, path: string): boolean {
  if (request.method === "OPTIONS") return true;
  if (!isRead(request)) return false;
  return (
    path === "/api/health/db" ||
    path === "/api/version" ||
    // WhatsApp's handshake when the webhook address is set up; it reads one secret.
    path === "/api/webhooks/whatsapp" ||
    path.startsWith("/_next/static/")
  );
}

/** A page being opened, which always gets a page with status 200: the phone apps replace an error page with their own. */
function opensPage(request: Request, path: string): boolean {
  const dest = request.headers.get("sec-fetch-dest");
  if (dest) return dest === "document" || dest === "iframe" || dest === "frame";
  return (
    isRead(request) &&
    !path.startsWith("/api/") &&
    !path.startsWith("/.well-known/") &&
    !path.startsWith("/_next/") &&
    !request.headers.has("rsc") &&
    !(request.headers.get("accept") ?? "").startsWith("image/")
  );
}

const cookie = (request: Request, name: string): string => {
  const found = (request.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${name}=`));
  try {
    return decodeURIComponent(found?.slice(name.length + 1) ?? "").trim();
  } catch {
    return "";
  }
};

/** The code only opens this door, for this window: the tester still signs in as usual. */
async function isTester(request: Request, status: UpgradeStatus): Promise<boolean> {
  const hash = status.window?.testerHash;
  const pass = request.headers.get(TESTER_HEADER)?.trim() || cookie(request, TESTER_COOKIE);
  if (!hash || !pass || pass.length > 200) return false;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pass)));
  let diff = 0;
  digest.forEach((b, i) => (diff |= b ^ parseInt(hash.slice(i * 2, i * 2 + 2), 16)));
  return diff === 0;
}

const json = (request: Request, status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(request.method === "HEAD" ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });

const iso = (at: number | null | undefined) => (at == null ? null : new Date(at).toISOString());

async function ownStatus(request: Request, env: HeldEnv, keepAlive: KeepAlive | null): Promise<Response> {
  const code = upgradeCode(env);
  const detailed = new URL(request.url).searchParams.get("detail") === "1";
  // Nobody's work waits for this answer, and an old "open" here would lift a cover or mislead the IT Hub: the hub is asked first.
  const status: UpgradeStatus = code ? await upgradeStatus(env, code, keepAlive, 0) : { phase: "open", window: null, forcedOpen: false, forcedOpenUntil: null };
  const shown = status.phase === "open" ? null : status.window;
  const detail = detailed ? { known: status.window !== null, ...(await readiness(env, code)) } : {};
  return json(request, 200, {
    state: status.phase,
    covered: code !== null,
    forcedOpen: status.forcedOpen,
    forcedOpenUntil: iso(status.forcedOpenUntil),
    changedAt: status.window?.changedAt ?? null,
    windowId: shown?.windowId ?? null,
    now: new Date().toISOString(),
    startsAt: iso(shown?.startsAt),
    serverClosesAt: iso(shown?.serverClosesAt),
    expectedEndAt: shown?.expectedEndAt ?? null,
    note: shown ? { en: shown.note, zh: "" } : null,
    ...announced(status, Date.now()),
    tester: await isTester(request, status),
    ...detail,
  });
}

function refuse(request: Request, path: string, status: UpgradeStatus): Response {
  const window = status.window;
  if (opensPage(request, path)) {
    const page = noticePage({ expectedEndAt: window?.expectedEndAt ?? null, note: window?.note ?? "" });
    return new Response(request.method === "HEAD" ? null : page, { status: 200, headers: { ...NOTICE_PAGE_HEADERS, "cache-control": "no-store", [UPGRADE_HEADER]: "closed" } });
  }
  const cors: Record<string, string> = path.startsWith("/api/mcp") || path.startsWith("/.well-known/")
    ? { ...CORS_HEADERS, "Access-Control-Expose-Headers": `${CORS_HEADERS["Access-Control-Expose-Headers"]}, X-System-Upgrade` }
    : {};
  return json(
    request,
    503,
    { ok: false, error: REFUSED_WORDS, message: REFUSED_WORDS, code: "SYSTEM_UPGRADE", expectedEndAt: window?.expectedEndAt ?? null },
    { ...cors, "retry-after": "60", [UPGRADE_HEADER]: "closed" }
  );
}

/** Answers the request itself, or null to let it through. */
export async function systemUpgradeGate(request: Request, env: HeldEnv, keepAlive: KeepAlive | null): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path === UPGRADE_STATUS_PATH && isRead(request)) return ownStatus(request, env, keepAlive);
  if (alwaysOpen(request, path)) return null;
  const code = upgradeCode(env);
  if (!code) return null;
  const fromWhatsApp = path === HELD_PATH && request.method === "POST";
  const kind = callKind(request.method, path);
  const keep = fromWhatsApp ? () => holdDelivery(request, env, code) : kind ? () => holdCall(request, env, code, kind) : null;
  // No person waits for the scheduler, WhatsApp or another system: they ask the hub instead of trusting an "open" from minutes ago.
  const status = await upgradeStatus(env, code, keepAlive, path === "/api/cron" || keep ? 0 : isRead(request) ? Infinity : SAVE_TRUSTS_MS);
  // Outside senders do not wait for the end of the maintenance: what they bring is kept (held.ts).
  if (keep) {
    if (status.phase === "closed") return (await keep()) ?? refuse(request, path, status);
    // Open although its closing has begun (not confirmed here): other servers may be filling the box under the same number.
    const begun = status.window?.on && Date.now() >= (status.window.startsAt ?? 0);
    const reopenedAt = status.phase === "open" && status.window && !begun ? status.window.changedAt : null;
    if (reopenedAt === 0 || !(await boxHasDeliveries(env, code, reopenedAt))) return null;
    return (await keep()) ?? refuse(request, path, status);
  }
  if (status.phase === "open") return null;
  // The scheduler stops at the announced time, 90 seconds before the door closes, so that no run is cut by it. Testers do not start it.
  if (path === "/api/cron") {
    return status.phase === "closed" || Date.now() >= (status.window?.startsAt ?? Infinity) ? refuse(request, path, status) : null;
  }
  if (status.phase !== "closed" || (await isTester(request, status))) return null;
  // Said once and not sent again: without it, a person whose account ended would still be signed in here afterwards.
  if (path === SIGN_OUT_PATH && request.method === "POST") return (await holdSignOut(request, env, code)) ?? refuse(request, path, status);
  return refuse(request, path, status);
}
