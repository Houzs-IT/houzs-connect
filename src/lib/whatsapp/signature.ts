// Proof that a webhook delivery came from Meta.
//
// Meta signs every delivery: `X-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256
// of the raw request body keyed with the app secret. Without checking it, anyone
// who knows https://chat.houzscentury.com/api/webhooks/whatsapp can post a
// "customer message": it lands in an inbox, and with auto replies on, the system
// answers it. WebCrypto, because this runs in a Cloudflare Worker.

export type SignatureState = "valid" | "invalid" | "absent" | "off" | "unconfigured";

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compare without leaking where the first difference is. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signatureState(
  rawBody: string,
  header: string | null,
  appSecret: string | undefined,
  whatsappMode: string | undefined
): Promise<SignatureState> {
  // Fail closed: with no secret only DEMO (local dev, previews) skips the check.
  if (!appSecret) return whatsappMode === "DEMO" ? "off" : "unconfigured";
  if (!header || !header.startsWith("sha256=")) return "absent";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  return sameText(hex(mac), header.slice("sha256=".length).toLowerCase()) ? "valid" : "invalid";
}

/**
 * Whether an unverified delivery must be refused.
 *
 * `armed` is true unless WHATSAPP_SIGNATURE_ARMING=1 (security audit
 * 2026-12-15, CN-21): with a secret set, anything that does not verify is
 * refused. The self-arming mode is for setting up a new secret only — a
 * failing signature is let through and flagged until one real delivery proves
 * the secret right. It used to be the normal mode, and it disarmed itself after
 * 30 days without a verified delivery. A LIVE Worker with no secret refuses everything.
 */
export function signatureEnforced(armingMode: boolean, armedByDelivery: boolean): boolean {
  return !armingMode || armedByDelivery;
}

/** See signatureEnforced: `armed` comes from it. */
export function mustRefuse(state: SignatureState, armed: boolean): boolean {
  return state === "unconfigured" || (armed && (state === "invalid" || state === "absent"));
}
