// ERP-account auth for Houzs Connect.
//
// Staff log in with their REAL Houzs ERP email + password. Connect shares the
// ERP's Supabase database, so it verifies credentials straight against
// `public.users` (the ERP's user table) — same PBKDF2 scheme the ERP uses
// (services/auth.ts). No ERP-side change, no second password to manage.
//
// The session is a stateless signed cookie (HMAC-SHA256 over
// memberId.expiry.signedAt; older ones carry memberId.expiry only), so there's no session table to keep. SESSION_SECRET must be set (env/secret).

// ── PBKDF2 (ported verbatim from the ERP so hashes verify identically) ──
const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_HASH = "SHA-256";
const KEY_BITS = 256;

const enc = (s: string): BufferSource => new TextEncoder().encode(s) as BufferSource;

function b64ToBytes(b64: string): Uint8Array {
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bytesToB64Url(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Verify a password against the ERP's `salt$hash` (both base64) format. */
export async function verifyErpPassword(password: string, stored: string): Promise<boolean> {
  if (!stored || !stored.includes("$")) return false;
  const [saltB64, hashB64] = stored.split("$");
  if (!saltB64 || !hashB64) return false;
  const salt = b64ToBytes(saltB64);
  const expected = b64ToBytes(hashB64);
  const key = await crypto.subtle.importKey("raw", enc(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS, hash: PBKDF2_HASH },
    key,
    KEY_BITS
  );
  const got = new Uint8Array(bits);
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ expected[i];
  return diff === 0;
}

// ── Stateless signed session (HMAC-SHA256) ──

// How long a sign-in lasts, counted from the sign-in itself; using the app does not extend it.
export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000; // 7 days: a computer (no "Remember me" box), and two-part tokens
export const PHONE_SESSION_TTL_MS = 12 * 3600 * 1000; // a phone or the app, box not ticked
export const REMEMBER_TTL_MS = 30 * 24 * 3600 * 1000; // a phone or the app, box ticked

/** `remember` is what the sign-in form sent: null = it showed no box (a computer).
 *  The page's word only, so it decides nothing but this person's own session length. */
export function sessionTtl(remember: string | null): number {
  if (remember === null) return SESSION_TTL_MS;
  return remember === "true" ? REMEMBER_TTL_MS : PHONE_SESSION_TTL_MS;
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc(data));
  return bytesToB64Url(new Uint8Array(sig));
}

/** "Log in as" (lib/login-as.ts): the Super Admin's own member row behind a session that
 *  stands on somebody else's, and when the session they left ends. */
export type LoginAs = { by: string; byEndsAtMs: number };
const loginAsPart = (a: LoginAs | null) => (a ? `.${a.by}.${a.byEndsAtMs}` : "");

/** token = "<memberId>.<expiryMs>.<signedMs>.<hmac>" — memberId is a cuid (no dots).
 *  "Log in as": "<memberId>.<expiryMs>.<signedMs>.<by>.<byEndsMs>.<hmac>".
 *  Without `expiresAtMs` the session is the shortest one. */
export async function signSession(memberId: string, secret: string, expiresAtMs = Date.now() + PHONE_SESSION_TTL_MS, loginAs: LoginAs | null = null): Promise<string> {
  const payload = `${memberId}.${expiresAtMs}.${Date.now()}${loginAsPart(loginAs)}`;
  return `${payload}.${await hmac(secret, payload)}`;
}

/** Whose "Log in as" this session token (already verified) is; null = the person's own. A session
 *  signed in its place carries it on, or it would become the other person's own session. */
export function sessionLoginAs(token: string | undefined): LoginAs | null {
  const parts = (token ?? "").split(".");
  return parts.length === 6 && parts[0] !== "h" ? { by: parts[3], byEndsAtMs: Number(parts[4]) } : null;
}

export async function verifySession(token: string, secret: string): Promise<string | null> {
  const parts = token.split(".");
  // Three parts: signed before the sign-in time was carried; good until it expires.
  // "h" is a handoff pass, never a session.
  if (![3, 4, 6].includes(parts.length) || parts[0] === "h") return null;
  const sig = parts[parts.length - 1];
  const expected = await hmac(secret, parts.slice(0, -1).join("."));
  // constant-time-ish compare
  if (sig.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return null;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Date.now()) return null;
  return parts[0];
}

/** When a session token (already verified) stops working. Null when unreadable. */
export function sessionExpiresAt(token: string): number | null {
  const exp = Number(token.split(".")[1]);
  return Number.isFinite(exp) ? exp : null;
}

/** When a session token (already verified) was signed. Null when unreadable. */
export function sessionIssuedAt(token: string): number | null {
  const parts = token.split(".");
  const at = parts.length > 3 ? Number(parts[2]) : Number(parts[1]) - SESSION_TTL_MS;
  return Number.isFinite(at) ? at : null;
}

/** The end of the session this browser holds. A session signed in its place (another company,
 *  another address) ends then too, never later. Null when it holds none that works. */
export async function heldSessionEnd(token: string | undefined, secret: string): Promise<number | null> {
  return token && (await verifySession(token, secret)) ? sessionExpiresAt(token) : null;
}

type ConnectRole = "OWNER" | "ADMIN" | "MANAGER" | "AGENT" | "SALES" | "DRIVER" | "VIEWER";

/** ERP role name (lower case) → Connect role. Exact names only: a substring match made
 *  any role containing "it" (Credit…, Site…, Auditor) an ADMIN. Names from the Houzs ERP
 *  public.roles [YH, chat, 2026-11-27] plus the staging names (lib/staging-logins.ts). */
const ERP_ROLES: Record<string, ConnectRole> = {
  owner: "OWNER",
  "super admin": "ADMIN", // SUPER_ADMIN is granted in Connect, never from the ERP
  admin: "ADMIN",
  "it admin": "ADMIN",
  "it admin (agreement approver)": "ADMIN",
  "it admin (with approval)": "ADMIN",
  "logistic admin": "ADMIN",
  manager: "MANAGER",
  "managing director": "MANAGER",
  "sales director": "MANAGER",
  "sales director (price approver)": "MANAGER",
  sales: "SALES",
  "sales person": "SALES",
  driver: "DRIVER",
  viewer: "VIEWER",
  "calendar viewer": "VIEWER",
  agent: "AGENT",
  "bd exec": "AGENT",
  finance: "AGENT",
  "finance executive": "AGENT",
  helper: "AGENT",
  hr: "AGENT",
  "hr & operation executive": "AGENT",
  logistic: "AGENT",
  marketing: "AGENT",
  "new member (no access)": "AGENT",
  "ops exec": "AGENT",
  "pg wh assistant": "AGENT",
  purchaser: "AGENT",
  "senior operation executive": "AGENT",
  storekeeper: "AGENT",
};

/** Map an ERP role name to Connect's Role enum. An unlisted name gets the least access (VIEWER). */
export function roleFromErp(erpRole: string | null | undefined): ConnectRole {
  return ERP_ROLES[(erpRole ?? "").trim().toLowerCase()] ?? "VIEWER";
}

/** Connect has a role for this ERP role name; any other maps to read only (VIEWER). */
export function knownErpRole(erpRole: string | null | undefined): boolean {
  return (erpRole ?? "").trim().toLowerCase() in ERP_ROLES;
}

export const SESSION_COOKIE = "hc_session";

/** How the session cookie is written. One place, because three paths write it
 *  (sign-in, switching company, opening a unified-inbox thread of another
 *  company) and a drift between them would sign someone out on a switch. */
export function sessionCookieOptions(expiresAtMs: number) {
  return {
    httpOnly: true,
    secure: true,
    sameSite: "lax" as const,
    path: "/",
    maxAge: Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000)),
  };
}
// ── Moving a session to another company's address (CONNECT-0003) ──
// Each company has its own address (chat.hookka.com …) and a cookie belongs to
// one address, so switching company carries the session over with a pass that
// lives one minute: "h.<memberId>.<expiryMs>.<sessionEndMs>.<hmac>", with
// ".<by>.<byEndsMs>" before the signature for "Log in as". It can
// never pass verifySession; it is accepted only by /api/session/handoff.
const HANDOFF_TTL_MS = 60 * 1000;

export async function signHandoff(memberId: string, secret: string, sessionEndsAtMs = Date.now() + PHONE_SESSION_TTL_MS, loginAs: LoginAs | null = null): Promise<string> {
  const payload = `h.${memberId}.${Date.now() + HANDOFF_TTL_MS}.${sessionEndsAtMs}${loginAsPart(loginAs)}`;
  return `${payload}.${await hmac(secret, payload)}`;
}

/** When a handoff pass (already verified) was signed. Null when unreadable. */
export function handoffIssuedAt(token: string): number | null {
  const exp = Number(token.split(".")[2]);
  return Number.isFinite(exp) ? exp - HANDOFF_TTL_MS : null;
}

/** When the session a handoff pass (already verified) carries over ends. A four-part
 *  pass, from before the end was carried, gets what a session got then. */
export function handoffSessionEnd(token: string): number | null {
  const parts = token.split(".");
  if (parts.length > 4) return Number.isFinite(Number(parts[3])) ? Number(parts[3]) : null;
  const signed = handoffIssuedAt(token);
  return signed === null ? null : signed + SESSION_TTL_MS;
}

/** sessionLoginAs for a handoff pass (already verified). */
export function handoffLoginAs(token: string): LoginAs | null {
  const parts = token.split(".");
  return parts.length === 7 ? { by: parts[4], byEndsAtMs: Number(parts[5]) } : null;
}

export async function verifyHandoff(token: string, secret: string): Promise<string | null> {
  const parts = token.split(".");
  if (![4, 5, 7].includes(parts.length) || parts[0] !== "h") return null;
  const sig = parts[parts.length - 1];
  const expected = await hmac(secret, parts.slice(0, -1).join("."));
  if (sig.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return null;
  if (!Number.isFinite(Number(parts[2])) || Number(parts[2]) < Date.now()) return null;
  return parts[1];
}
