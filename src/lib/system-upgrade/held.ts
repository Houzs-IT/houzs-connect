// WhatsApp deliveries that arrive while Connect is closed. WhatsApp is told "received" only once
// the delivery lies encrypted in the file store; if that fails it gets a 503 and sends it again.
// put-back.ts works through them when Connect is open. No database here: it may be what is being
// upgraded.
//
//   system-upgrade/<CODE>/held/<arrival>-<id>    waiting, in order of arrival
//                                                WhatsApp's, and the calls of other systems (holdCall)
//   system-upgrade/<CODE>/failed/<arrival>-<id>  a person has to look (System Logs has the row)
//   system-upgrade/<CODE>/signouts/<arrival>-<id>  Hookka or Conts says a password changed or an account
//                                                ended; they say it once and do not send it again

import { callingErp } from "../calling-erp";
import { companyKeyRefusal, erpWebhookCaller, webhookAuth } from "../webhook-auth";
import { mustRefuse, signatureState } from "../whatsapp/signature";
import { onLiveFiles, upgradeCode, upgradeKey, type UpgradeEnv } from "./state";

export type HeldEnv = UpgradeEnv & Pick<CloudflareEnv, "SYSTEM_UPGRADE_HOLD_KEYS" | "WHATSAPP_APP_SECRET" | "WHATSAPP_MODE" | "CRON_SECRET" | "HOOKKA_LOGIN_KEY" | "CONTS_LOGIN_KEY" | "ERP_WEBHOOK_SECRET" | "THECONTS_WEBHOOK_SECRET" | "DRIVER_WEBHOOK_SECRET">;

export const HELD_PATH = "/api/webhooks/whatsapp";
export const SIGN_OUT_PATH = "/api/erp/password-changed";
/** The `source` of a delivery's row in System Logs that a person has to look at. */
export const PERSON_SOURCE = "whatsapp-check";
const LARGEST = 10 * 1024 * 1024;
/** Servers still remembering "closed" may put something in the box for this long after the opening. */
const LATE_MS = 5 * 60_000;

export const heldPrefix = (code: string) => upgradeKey(code, "held/");
export const failedPrefix = (code: string) => upgradeKey(code, "failed/");
export const signOutPrefix = (code: string) => upgradeKey(code, "signouts/");

const bytesOf = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
function textOf(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

/** SYSTEM_UPGRADE_HOLD_KEYS: "1:<base64 of 32 bytes>", later "1:...,2:...". The highest number locks; every number opens. */
export function holdKeys(env: Pick<HeldEnv, "SYSTEM_UPGRADE_HOLD_KEYS">): Map<number, Uint8Array<ArrayBuffer>> {
  const keys = new Map<number, Uint8Array<ArrayBuffer>>();
  for (const part of (env.SYSTEM_UPGRADE_HOLD_KEYS ?? "").split(",")) {
    const m = part.trim().match(/^(\d{1,4}):([A-Za-z0-9+/]{43}=)$/);
    if (m) keys.set(Number(m[1]), bytesOf(m[2]));
  }
  return keys;
}

const cipher = (key: Uint8Array<ArrayBuffer>, use: "encrypt" | "decrypt") => crypto.subtle.importKey("raw", key, "AES-GCM", false, [use]);

export async function seal(env: HeldEnv, name: string, text: string): Promise<string> {
  const keys = holdKeys(env);
  if (!keys.size) throw new Error("SYSTEM_UPGRADE_HOLD_KEYS is not set");
  const k = Math.max(...keys.keys());
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(name) }, await cipher(keys.get(k)!, "encrypt"), new TextEncoder().encode(text));
  return JSON.stringify({ v: 1, k, iv: textOf(iv), data: textOf(new Uint8Array(data)) });
}

/** The key that locked it is not among the settings: nothing is wrong with the delivery itself. */
export class MissingKey extends Error {}

export async function unseal(env: Pick<HeldEnv, "SYSTEM_UPGRADE_HOLD_KEYS">, name: string, sealed: string): Promise<string> {
  const box = JSON.parse(sealed) as { k: number; iv: string; data: string };
  const key = holdKeys(env).get(box.k);
  if (!key) throw new MissingKey(`key ${Number(box.k)} is not in SYSTEM_UPGRADE_HOLD_KEYS`);
  const text = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytesOf(box.iv), additionalData: new TextEncoder().encode(name) }, await cipher(key, "decrypt"), bytesOf(box.data));
  return new TextDecoder().decode(text);
}

const answer = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });

/** Takes a delivery into the box. Null: it cannot be kept, and the sender has to send it again. */
export async function holdDelivery(request: Request, env: HeldEnv, code: string): Promise<Response | null> {
  // A preview shares the live file store and must not touch a customer's message.
  if (onLiveFiles(env)) return null;
  try {
    const arrived = new Date();
    if (Number(request.headers.get("content-length") ?? 0) > LARGEST) return null;
    const raw = await request.text();
    if (raw.length > LARGEST) return null;
    // Nobody but WhatsApp can fill the box: the same rule as the webhook itself.
    if (mustRefuse(await signatureState(raw, request.headers.get("x-hub-signature-256"), env.WHATSAPP_APP_SECRET, env.WHATSAPP_MODE))) {
      return answer(401, { ok: false });
    }
    if (!env.FILES) throw new Error("no file store");
    const name = `${arrived.toISOString()}-${crypto.randomUUID()}`;
    await env.FILES.put(heldPrefix(code) + name, await seal(env, name, raw));
    counted = null;
    return answer(200, { ok: true, held: true });
  } catch (e) {
    console.error("[system-upgrade] a WhatsApp delivery could not be kept: WhatsApp is asked to send it again", e instanceof Error ? e.message : e);
    return null;
  }
}

/** A call of another system, as it lies in the box. Secrets are never stored: of an API key only its SHA-256, as in connect.api_key. */
export type KeptCall =
  | { kind: "erp" | "driver"; body: Record<string, unknown> }
  | { kind: "message"; body: Record<string, unknown>; keyHash: string; onBehalf: string };

const CALL_PATHS = { "/api/webhooks/erp": "erp", "/api/webhooks/driver": "driver", "/api/v1/messages": "message" } as const;
export const callKind = (method: string, path: string): KeptCall["kind"] | null =>
  method === "POST" && path in CALL_PATHS ? CALL_PATHS[path as keyof typeof CALL_PATHS] : null;

const LARGEST_CALL = 256 * 1024;
/** An API key can only be checked in the database, so strangers could fill the box: this is where it ends for them. */
const MOST_UNCHECKED = 2_000;

/**
 * Takes a call of another system into the same box, behind what came before it. It says no to what the
 * door itself says no to without the database. Null: it cannot be kept.
 */
export async function holdCall(request: Request, env: HeldEnv, code: string, kind: KeptCall["kind"]): Promise<Response | null> {
  if (onLiveFiles(env)) return null;
  try {
    const arrived = new Date();
    let onlyCompany: string | null = null;
    let key = "";
    if (kind === "erp") {
      const caller = await erpWebhookCaller(request.headers, env.ERP_WEBHOOK_SECRET, [{ companySlug: "the-conts", secret: env.THECONTS_WEBHOOK_SECRET }], env.WHATSAPP_MODE);
      if (caller.auth === "unconfigured") return null;
      if (caller.auth !== "ok") return answer(401, { ok: false, error: "unauthorized" });
      onlyCompany = caller.onlyCompany;
    } else if (kind === "driver") {
      const auth = await webhookAuth(request.headers, env.DRIVER_WEBHOOK_SECRET, env.WHATSAPP_MODE);
      if (auth === "unconfigured") return null;
      if (auth !== "ok") return answer(401, { ok: false, error: "unauthorized" });
    } else {
      key = /^Bearer (hc_[0-9a-f]{48})$/.exec(request.headers.get("authorization")?.trim() ?? "")?.[1] ?? "";
      if (!key) return answer(401, { error: "Missing or invalid API key. Send Authorization: Bearer hc_…" });
      const counts = await heldCounts(env, code);
      if (!counts || counts.held >= MOST_UNCHECKED) return null;
    }
    const raw = await request.text();
    if (raw.length > LARGEST_CALL) return null;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return answer(400, { ok: false, error: "invalid json" });
    }
    const missing = kind === "erp" ? !body?.phone && "phone required" : kind === "driver" ? !(body?.phone && body?.event) && "phone and event required" : !(body?.phone && body?.template) && "phone and template are required.";
    if (missing) return answer(400, { ok: false, error: missing });
    const refusal = companyKeyRefusal(onlyCompany, body);
    if (refusal) return answer(refusal === "automation required" ? 400 : 403, { ok: false, error: refusal });
    if (!env.FILES) throw new Error("no file store");
    const call: KeptCall = kind === "message"
      ? { kind, body, keyHash: [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))].map((b) => b.toString(16).padStart(2, "0")).join(""), onBehalf: request.headers.get("x-on-behalf-of") ?? "" }
      : { kind, body };
    const name = `${arrived.toISOString()}-${crypto.randomUUID()}`;
    await env.FILES.put(heldPrefix(code) + name, await seal(env, name, JSON.stringify({ call })));
    counted = null;
    if (kind === "message") return answer(202, { ok: true, held: true, status: "HELD" });
    // The Conts reads an empty or missing "triggered" as "not sent" and its staff would send again.
    return answer(200, { ok: true, held: true, ...(typeof body.automation === "string" && body.automation ? { triggered: [body.automation], runs: [] } : {}) });
  } catch (e) {
    console.error("[system-upgrade] a call of another system could not be kept", e instanceof Error ? e.message : e);
    return null;
  }
}

/** Keeps "this account's password changed". Null: it cannot be kept, and the caller is refused like anybody else. */
export async function holdSignOut(request: Request, env: HeldEnv, code: string): Promise<Response | null> {
  if (onLiveFiles(env)) return null;
  try {
    const system = await callingErp(request.headers, env);
    if (!system) return answer(401, { error: "Not allowed." });
    const said = (await request.json().catch(() => null)) as { email?: unknown } | null;
    const email = typeof said?.email === "string" ? said.email.trim().toLowerCase().slice(0, 200) : "";
    if (!email.includes("@")) return answer(400, { error: "email is required." });
    if (!env.FILES) throw new Error("no file store");
    const name = `${new Date().toISOString()}-${crypto.randomUUID()}`;
    await env.FILES.put(signOutPrefix(code) + name, await seal(env, name, JSON.stringify({ system, email })));
    counted = null;
    return answer(200, { ok: true, held: true });
  } catch (e) {
    console.error("[system-upgrade] a changed password could not be kept", e instanceof Error ? e.message : e);
    return null;
  }
}

let emptySince: number | null = null;

/**
 * Connect is open again and earlier deliveries still wait: a new one joins them, so that a
 * customer's Amend is never handled before the Confirm they pressed first. `reopenedAt` is when
 * the hub last changed the switch, null when that is not known.
 */
export async function boxHasDeliveries(env: HeldEnv, code: string, reopenedAt: number | null): Promise<boolean> {
  if (!env.FILES || onLiveFiles(env) || (reopenedAt !== null && emptySince === reopenedAt)) return false;
  try {
    const { objects } = await env.FILES.list({ prefix: heldPrefix(code), limit: 1 });
    if (!objects.length && reopenedAt !== null && Date.now() > reopenedAt + LATE_MS) emptySince = reopenedAt;
    return objects.length > 0;
  } catch (e) {
    console.error("[system-upgrade] the box could not be looked at: handling this delivery now", e instanceof Error ? e.message : e);
    return false;
  }
}

/** Short: the IT Hub shows the number while messages are still coming in. */
const COUNT_MS = 10_000;
let counted: { at: number; held: number; failed: number } | null = null;

/** For the IT Hub's page: how many wait. Null when the file store does not answer. */
export async function heldCounts(env: HeldEnv, code: string): Promise<{ held: number; failed: number } | null> {
  if (counted && Date.now() - counted.at < COUNT_MS) return { held: counted.held, failed: counted.failed };
  try {
    const count = async (prefix: string) => {
      let n = 0;
      for (let cursor: string | undefined; ; ) {
        const page = await env.FILES!.list({ prefix, cursor });
        n += page.objects.length;
        if (!page.truncated || n >= 20_000) return n;
        cursor = page.cursor;
      }
    };
    counted = { at: Date.now(), held: (await count(heldPrefix(code))) + (await count(signOutPrefix(code))), failed: await count(failedPrefix(code)) };
    return { held: counted.held, failed: counted.failed };
  } catch {
    return null;
  }
}

/**
 * For the IT Hub, which closes only a system that is ready. "missing" is shown there as it stands;
 * a count of null means it could not be counted, never that nothing waits.
 */
export async function readiness(env: HeldEnv, code: string | null): Promise<{ ready: boolean; missing: string[]; held: number | null; failed: number | null }> {
  const counts = code ? await heldCounts(env, code) : null;
  const missing = [
    !code && "The setting SYSTEM_UPGRADE_CODE is missing, so the switch does nothing here.",
    !holdKeys(env).size && "The key that protects kept WhatsApp messages is missing or cannot be read (SYSTEM_UPGRADE_HOLD_KEYS).",
    code && !counts && "The file store that keeps WhatsApp messages does not answer.",
    !env.WHATSAPP_APP_SECRET && env.WHATSAPP_MODE !== "DEMO" && "WhatsApp messages cannot be checked, so none would be kept (WHATSAPP_APP_SECRET).",
    !env.CRON_SECRET && env.CONNECT_STAGING !== "1" && "The timer that puts kept messages back is not set up (CRON_SECRET).",
  ].filter((m): m is string => !!m);
  return { ready: !missing.length, missing, held: counts?.held ?? null, failed: counts?.failed ?? null };
}

/**
 * Staging has no scheduler of its own, so its Worker has this one (edge/worker.js, [env.staging.triggers]).
 * It works only while something kept is waiting, and through the same address as the live scheduler.
 */
export async function stagingTimer(env: HeldEnv, send: (request: Request, env: HeldEnv) => Promise<Response>): Promise<number | null> {
  const code = env.CONNECT_STAGING === "1" ? upgradeCode(env) : null;
  const counts = code && (await heldCounts(env, code));
  if (!counts || counts.held + counts.failed === 0) return null;
  // Made up for this one call: staging needs no secret of its own for it.
  const key = crypto.randomUUID();
  const res = await send(new Request("https://staging.invalid/api/cron", { method: "POST", headers: { "x-cron-key": key } }), { ...env, CRON_SECRET: key });
  await res.arrayBuffer();
  return res.status;
}

/** For tests: a server that has just started. */
export function forgetHeld(): void {
  emptySince = null;
  counted = null;
}
