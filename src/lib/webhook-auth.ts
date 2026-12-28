// Shared-secret check for the inbound automation webhooks (/api/webhooks/erp and
// /api/webhooks/driver).
//
// Without it, anyone who knows https://chat.houzscentury.com/api/webhooks/erp can
// POST a phone number and an automation name: the contact is upserted and the
// automation runs, which in LIVE sends real WhatsApp messages to that number.
//
// The caller sends the secret as either header:
//   x-connect-key: <secret>
//   Authorization: Bearer <secret>
// WebCrypto, because this runs in a Cloudflare Worker.

export type WebhookAuth = "ok" | "unauthorized" | "unconfigured";

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/**
 * Compare without leaking where the first difference is — or the secret's length:
 * both sides are hashed first, so the loop always runs over 32 bytes.
 */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** A shared secret sent by the caller against the Worker's own. An unset secret matches nothing. */
export async function sharedSecretMatches(given: string | null | undefined, secret: string | null | undefined): Promise<boolean> {
  return !!secret && !!given && (await sameSecret(given, secret));
}

/** The key the caller presented, from `x-connect-key` or `Authorization: Bearer`. */
export function presentedKey(headers: Headers): string | null {
  const direct = headers.get("x-connect-key")?.trim();
  if (direct) return direct;
  const auth = headers.get("authorization")?.trim();
  const m = auth?.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/**
 * Decide whether a webhook call may proceed.
 *
 * With no secret configured the route FAILS CLOSED unless WhatsApp is explicitly in
 * DEMO (local dev, PR previews), where nothing reaches a customer. A missing secret
 * on the LIVE Worker must not quietly reopen the endpoint.
 */
export async function webhookAuth(
  headers: Headers,
  secret: string | undefined,
  whatsappMode: string | undefined
): Promise<WebhookAuth> {
  if (!secret) return whatsappMode === "DEMO" ? "ok" : "unconfigured";
  const key = presentedKey(headers);
  if (!key) return "unauthorized";
  return (await sameSecret(key, secret)) ? "ok" : "unauthorized";
}

/** A caller whose key works for one company only. */
export interface CompanyKey {
  companySlug: string;
  secret: string | undefined;
}

export type ErpCaller =
  | { auth: "ok"; /** Set when the key belongs to one company: the only company it may send for. */ onlyCompany: string | null }
  | { auth: "unauthorized" | "unconfigured" };

/**
 * Who is calling /api/webhooks/erp. The Houzs ERP's shared secret works as it always has;
 * a company key (The Conts ERP) is accepted next to it, for that company alone, so one ERP's
 * key can be changed or leaked without touching the other's customers.
 */
export async function erpWebhookCaller(
  headers: Headers,
  shared: string | undefined,
  companyKeys: readonly CompanyKey[],
  whatsappMode: string | undefined
): Promise<ErpCaller> {
  const auth = await webhookAuth(headers, shared, whatsappMode);
  if (auth === "ok") return { auth, onlyCompany: null };
  const key = presentedKey(headers);
  for (const k of companyKeys) {
    if (await sharedSecretMatches(key, k.secret)) return { auth: "ok", onlyCompany: k.companySlug };
  }
  return { auth };
}

/** Whether this is the Houzs TMS's own key. The ERP's key stays the ERP's, should both ever be set the same. */
export async function isTmsKey(headers: Headers, tmsSecret: string | undefined, shared: string | undefined): Promise<boolean> {
  const key = presentedKey(headers);
  return (await sharedSecretMatches(key, tmsSecret)) && !(await sharedSecretMatches(key, shared));
}

/**
 * Why a company key may not make this call, or null when it may. The company must be named:
 * without one the send would run under Houzs Century. So must the automation: without one every
 * enabled ERP automation of the company would message the guest.
 */
export function companyKeyRefusal(
  onlyCompany: string | null,
  body: { companySlug?: unknown; automation?: unknown }
): string | null {
  if (!onlyCompany) return null;
  if (body.companySlug !== onlyCompany) return `this key may only send for ${onlyCompany}`;
  if (typeof body.automation !== "string" || !body.automation.trim()) return "automation required";
  return null;
}
