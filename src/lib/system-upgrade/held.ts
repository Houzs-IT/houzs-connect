// WhatsApp deliveries that arrive while Connect is closed. WhatsApp is told "received" only once
// the delivery lies encrypted in the file store; if that fails it gets a 503 and sends it again.
// put-back.ts works through them when Connect is open. No database here: it may be what is being
// upgraded.
//
//   system-upgrade/<CODE>/held/<arrival>-<id>    waiting, in order of arrival
//   system-upgrade/<CODE>/failed/<arrival>-<id>  a person has to look (System Logs has the row)

import { mustRefuse, signatureState } from "../whatsapp/signature";
import { upgradeKey, type UpgradeEnv } from "./state";

export type HeldEnv = UpgradeEnv & Pick<CloudflareEnv, "SYSTEM_UPGRADE_HOLD_KEYS" | "WHATSAPP_APP_SECRET" | "WHATSAPP_MODE">;

export const HELD_PATH = "/api/webhooks/whatsapp";
const LARGEST = 10 * 1024 * 1024;
/** Servers still remembering "closed" may put something in the box for this long after the opening. */
const LATE_MS = 5 * 60_000;

export const heldPrefix = (code: string) => upgradeKey(code, "held/");
export const failedPrefix = (code: string) => upgradeKey(code, "failed/");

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
  if (env.CONNECT_PREVIEW === "1") return null;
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
    return answer(200, { ok: true, held: true });
  } catch (e) {
    console.error("[system-upgrade] a WhatsApp delivery could not be kept: WhatsApp is asked to send it again", e instanceof Error ? e.message : e);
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
  if (!env.FILES || env.CONNECT_PREVIEW === "1" || (reopenedAt !== null && emptySince === reopenedAt)) return false;
  try {
    const { objects } = await env.FILES.list({ prefix: heldPrefix(code), limit: 1 });
    if (!objects.length && reopenedAt !== null && Date.now() > reopenedAt + LATE_MS) emptySince = reopenedAt;
    return objects.length > 0;
  } catch (e) {
    console.error("[system-upgrade] the box could not be looked at: handling this delivery now", e instanceof Error ? e.message : e);
    return false;
  }
}

const COUNT_MS = 30_000;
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
    counted = { at: Date.now(), held: await count(heldPrefix(code)), failed: await count(failedPrefix(code)) };
    return { held: counted.held, failed: counted.failed };
  } catch {
    return null;
  }
}

/** For tests: a server that has just started. */
export function forgetHeld(): void {
  emptySince = null;
  counted = null;
}
