"use server";

import { revalidatePath } from "next/cache";
import { and, asc, desc, eq } from "drizzle-orm";
import { bypassReadCache } from "@/db/fresh";
import { getDb } from "@/db/client";
import { channel, company } from "@/db/schema";
import { isLive } from "@/lib/whatsapp/cloud-api";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { BAD_PHONE_ID, isPhoneNumberId } from "@/lib/whatsapp/graph";
import { channelForNumber, loadRoutingTable } from "@/lib/whatsapp/channels";
import { assignNumber, type AssignTarget } from "@/lib/whatsapp/number-assignment";
import { recordNumberEvent, recordStatusSnapshot } from "@/lib/whatsapp/number-events";
import {
  activePhoneNumberId,
  addNumber,
  deregisterNumber,
  getNumber,
  listNumbers,
  registerNumber,
  requestCode,
  verifyCode,
  wabaConfig,
  wabaIdForLinks,
  whatsAppManagerNumbersUrl,
  type CodeMethod,
  type WabaNumber,
} from "@/lib/whatsapp/numbers";
import { isAdminRole } from "@/lib/permissions";
import { myModules } from "@/lib/full-access";
import { mayManageWaba, numberRefusal, WABA_SUPER_ONLY } from "@/lib/whatsapp/number-scope";
import { nothingSent, reviewer } from "@/lib/review-writes";

/**
 * Only OWNER and ADMIN, with the Settings module: the page's layout asks for it,
 * and a layout does not protect the actions behind the page.
 *
 * A higher bar than templates deliberately: everything in this file changes the
 * identity the company messages customers from, and `deregister` can take the
 * live number offline mid-day. An AGENT has no business here.
 */
async function requireAdmin(): Promise<boolean> {
  const me = await getCurrentMember();
  return !!me && isAdminRole(me.role) && (await myModules()).includes("settings");
}

/**
 * The gate for a change to ONE number (security audit 2026-12-15, CN-04): a
 * Super Admin, or an owner / admin (with the Settings module) of the company the
 * number is assigned to.
 * Every company's numbers share one WABA, so an admin gate alone let any
 * company's admin deregister or re-verify another company's number.
 */
async function numberGate(phoneId: string): Promise<ActionResult | null> {
  if (!isPhoneNumberId(phoneId)) return { ok: false, error: BAD_PHONE_ID };
  const me = await getCurrentMember();
  if (me?.role === "SUPER_ADMIN") return null;
  if (!(await myModules()).includes("settings")) return DENIED;
  const owner = me && isAdminRole(me.role) ? channelForNumber(await loadRoutingTable(getDb()), phoneId)?.channel.companyId ?? null : null;
  const refused = numberRefusal(me, owner);
  return refused ? { ok: false, error: refused } : null;
}

/** Add a number to the shared account, or move one between companies: Super Admin only (CN-04). */
async function wabaGate(): Promise<ActionResult | null> {
  const me = await getCurrentMember();
  if (!me || !isAdminRole(me.role)) return DENIED;
  return mayManageWaba(me) ? null : { ok: false, error: WABA_SUPER_ONLY };
}

/** Where a number's messages go, as the page shows it. */
export interface NumberAssignment {
  companyId: string;
  companyName: string;
  /** The company's slug, used to pick its logo. */
  companySlug: string | null;
  /** Reached only through the default sender setting, not written on a channel. */
  legacy: boolean;
}

export interface NumbersView {
  /** False when WHATSAPP_WABA_ID / WHATSAPP_TOKEN are not set (DEMO). */
  configured: boolean;
  /** False when the caller is not an owner/admin. */
  permitted: boolean;
  numbers: WabaNumber[];
  /** The id this app sends from, whether or not it is on the list above. */
  activeId: string | null;
  /** Deep link to WhatsApp Manager — the only place a number can be deleted. */
  managerUrl: string | null;
  /** Keyed by phone number id; null = not assigned, so its messages are refused. */
  assignments: Record<string, NumberAssignment | null>;
  /** Active companies a number can be assigned to. */
  companies: { id: string; name: string }[];
  /** Super Admin: may add numbers and assign them to companies (CN-04). Others see their company's numbers only. */
  wabaAdmin: boolean;
  error?: string;
}

/** Every number on the WABA, with the active sender and each number's company. */
export async function fetchNumbers(): Promise<NumbersView> {
  const activeId = activePhoneNumberId();
  const wabaId = wabaIdForLinks();
  const managerUrl = wabaId ? whatsAppManagerNumbersUrl(wabaId) : null;
  const me = await getCurrentMember();
  const wabaAdmin = mayManageWaba(me);
  const empty = { assignments: {}, companies: [], wabaAdmin };
  if (!(await requireAdmin())) {
    return {
      configured: true,
      permitted: false,
      numbers: [],
      activeId: null,
      managerUrl: null,
      ...empty,
    };
  }
  const cfg = wabaConfig();
  if (!cfg) {
    if (isLive()) return { configured: false, permitted: true, numbers: [], activeId, managerUrl, ...empty };
    return demoNumbers();
  }
  const res = await listNumbers(cfg);
  if (!res.ok) {
    return {
      configured: true,
      permitted: true,
      numbers: [],
      activeId,
      managerUrl,
      error: res.error,
      ...empty,
    };
  }

  // What Meta just said about each number, kept so it can be read back later
  // without the page open (number-events.ts).
  await recordStatusSnapshot(res.data).catch(() => {});

  const db = getDb();
  const [routing, companies] = await Promise.all([
    loadRoutingTable(db),
    db.query.company.findMany({
      columns: { id: true, name: true, slug: true },
      where: and(eq(company.active, true), bypassReadCache()),
      orderBy: asc(company.createdAt),
    }),
  ]);
  const nameOf = new Map(companies.map((c) => [c.id, c.name]));
  const slugOf = new Map(companies.map((c) => [c.id, c.slug]));
  const assignments: Record<string, NumberAssignment | null> = {};
  for (const n of res.data) {
    const hit = channelForNumber(routing, n.id);
    assignments[n.id] = hit
      ? {
          companyId: hit.channel.companyId,
          companyName: nameOf.get(hit.channel.companyId) ?? "an inactive company",
          companySlug: slugOf.get(hit.channel.companyId) ?? null,
          legacy: hit.legacy,
        }
      : null;
  }

  // An owner / admin sees and changes only their own company's numbers (CN-04).
  const mine = (id: string) => wabaAdmin || (!!me && assignments[id]?.companyId === me.companyId);
  return {
    configured: true,
    permitted: true,
    numbers: res.data.filter((x) => mine(x.id)),
    activeId: activeId && mine(activeId) ? activeId : null,
    managerUrl: wabaAdmin ? managerUrl : null,
    assignments: Object.fromEntries(Object.entries(assignments).filter(([id]) => mine(id))),
    companies: wabaAdmin ? companies : companies.filter((c) => c.id === me?.companyId),
    wabaAdmin,
  };
}

export interface ActionResult {
  ok: boolean;
  error?: string;
  /** Set by addPhoneNumber so the UI can carry on into verification. */
  id?: string;
  /** What Meta reports for the number right after the change (register/verify). */
  statusAfter?: string | null;
  /** Set by assignNumberToCompany. */
  companyName?: string;
}

const DENIED: ActionResult = {
  ok: false,
  error: "Only an owner or admin can change the company's WhatsApp numbers.",
};
const UNCONFIGURED: ActionResult = {
  ok: false,
  error: "WhatsApp is not connected yet. Ask IT to finish setting it up.",
};

/** Step 1 — put a new number on the WABA. */
export async function addPhoneNumber(input: {
  cc: string;
  phoneNumber: string;
  verifiedName: string;
}): Promise<ActionResult> {
  if (await reviewer()) return nothingSent;
  const denied = await wabaGate();
  if (denied) return denied;
  const cfg = wabaConfig();
  if (!cfg) return UNCONFIGURED;

  // Meta wants digits only. A pasted "+60 11-1110 8822" is the normal way a
  // person types a phone number and would otherwise come back as an opaque
  // "(#100) Invalid parameter" several seconds later.
  const cc = input.cc.replace(/\D/g, "");
  const national = input.phoneNumber.replace(/\D/g, "").replace(/^0+/, "");
  const name = input.verifiedName.trim();
  if (!cc) return { ok: false, error: "Country code is required (60 for Malaysia)." };
  if (!national) return { ok: false, error: "Enter the phone number." };
  if (!name) return { ok: false, error: "Enter the display name customers will see." };

  const res = await addNumber(cfg, { cc, phoneNumber: national, verifiedName: name });
  const result: ActionResult = res.ok ? { ok: true, id: res.data.id } : { ok: false, error: res.error };
  await recordNumberEvent("add", `+${cc}${national}`, result, { verifiedName: name });
  if (res.ok) revalidatePath("/settings/numbers");
  return result;
}

/** Step 2 — send the ownership code to the number. */
export async function sendVerificationCode(
  phoneId: string,
  method: CodeMethod
): Promise<ActionResult> {
  if (await reviewer()) return nothingSent;
  const denied = await numberGate(phoneId);
  if (denied) return denied;
  const cfg = wabaConfig();
  if (!cfg) return UNCONFIGURED;
  const res = await requestCode(cfg, phoneId, method);
  const result: ActionResult = res.ok ? { ok: true } : { ok: false, error: res.error };
  await recordNumberEvent(`request-code-${method.toLowerCase()}`, phoneId, result);
  if (res.ok) revalidatePath("/settings/numbers");
  return result;
}

/**
 * Meta's status for the number just after a change. A step can succeed while
 * the number still is not ready — the page has to say which, instead of a
 * success line the next reload contradicts.
 */
async function statusAfter(phoneId: string): Promise<string | null> {
  const cfg = wabaConfig();
  if (!cfg) return null;
  const fresh = await getNumber(cfg, phoneId);
  return fresh.ok ? fresh.data.connection : null;
}

/** Step 3 — submit the code that arrived. */
export async function confirmVerificationCode(
  phoneId: string,
  code: string
): Promise<ActionResult> {
  if (await reviewer()) return nothingSent;
  const denied = await numberGate(phoneId);
  if (denied) return denied;
  const cfg = wabaConfig();
  if (!cfg) return UNCONFIGURED;
  const digits = code.replace(/\D/g, "");
  if (!digits) return { ok: false, error: "Enter the code Meta sent." };
  const res = await verifyCode(cfg, phoneId, digits);
  const result: ActionResult = res.ok
    ? { ok: true, statusAfter: await statusAfter(phoneId) }
    : { ok: false, error: res.error };
  await recordNumberEvent("verify", phoneId, result);
  if (res.ok) revalidatePath("/settings/numbers");
  return result;
}

/** Step 4 — register for Cloud API. Until this runs, the number cannot send. */
export async function registerForCloudApi(
  phoneId: string,
  pin: string
): Promise<ActionResult> {
  if (await reviewer()) return nothingSent;
  const denied = await numberGate(phoneId);
  if (denied) return denied;
  const cfg = wabaConfig();
  if (!cfg) return UNCONFIGURED;
  const digits = pin.replace(/\D/g, "");
  // Checked here rather than left to Meta: a 5-digit PIN comes back as a
  // generic parameter error, and the person reading it has no way to know the
  // length was the problem.
  if (digits.length !== 6) {
    return { ok: false, error: "The two-step PIN must be exactly six digits." };
  }
  const res = await registerNumber(cfg, phoneId, digits);
  const result: ActionResult = res.ok
    ? { ok: true, statusAfter: await statusAfter(phoneId) }
    : { ok: false, error: res.error };
  await recordNumberEvent("register", phoneId, result);
  if (res.ok) revalidatePath("/settings/numbers");
  return result;
}

/**
 * Release a number from Cloud API.
 *
 * Refused for the number this app is currently sending from — deregistering it
 * stops every campaign, automation and inbox reply at once, and doing that by
 * misclicking a row is not a thing this page should permit. Point
 * WHATSAPP_PHONE_NUMBER_ID somewhere else first.
 */
export async function releaseFromCloudApi(phoneId: string): Promise<ActionResult> {
  if (await reviewer()) return nothingSent;
  const denied = await numberGate(phoneId);
  if (denied) return denied;
  const cfg = wabaConfig();
  if (!cfg) return UNCONFIGURED;
  if (phoneId === activePhoneNumberId()) {
    return {
      ok: false,
      error:
        "Connect sends from this number. Ask IT to change the sending number first, then release this one.",
    };
  }
  const res = await deregisterNumber(cfg, phoneId);
  const result: ActionResult = res.ok ? { ok: true } : { ok: false, error: res.error };
  await recordNumberEvent("release", phoneId, result);
  if (res.ok) revalidatePath("/settings/numbers");
  return result;
}

/**
 * Decide which company a number serves: its customers land in that company's
 * inbox and its replies go out from it. See src/lib/whatsapp/number-assignment.ts
 * for what is refused and why.
 */
export async function assignNumberToCompany(
  phoneId: string,
  target: AssignTarget
): Promise<ActionResult> {
  if (await reviewer()) return nothingSent;
  const denied = await wabaGate();
  if (denied) return denied;
  if (!isPhoneNumberId(phoneId)) return { ok: false, error: BAD_PHONE_ID };
  const cfg = wabaConfig();
  if (!cfg) return UNCONFIGURED;

  // The number's identity comes from Meta, not the browser: an id that is not
  // on this account is refused rather than written onto a channel.
  const fresh = await getNumber(cfg, phoneId);
  if (!fresh.ok) {
    const result: ActionResult = { ok: false, error: fresh.error };
    await recordNumberEvent("assign", phoneId, result);
    return result;
  }
  const listed = await listNumbers(cfg);
  if (listed.ok && !listed.data.some((n) => n.id === phoneId)) {
    return { ok: false, error: "That number is not on this WhatsApp Business Account." };
  }

  const out = await assignNumber(getDb(), fresh.data, target);
  const result: ActionResult = out.ok
    ? { ok: true, companyName: out.companyName }
    : { ok: false, error: out.error };
  await recordNumberEvent("assign", fresh.data.displayPhoneNumber, result, {
    company: out.ok ? out.companyName : null,
    createdCompany: out.ok ? out.createdCompany : false,
  });
  if (out.ok) {
    revalidatePath("/settings/numbers");
    revalidatePath("/inbox");
  }
  return result;
}

/**
 * DEMO mode (no Meta account): the company's channel rows as cards, so the
 * page can be looked at. Nothing here is Meta's word — every tile says DEMO.
 */
async function demoNumbers(): Promise<NumbersView> {
  const db = getDb();
  const [channels, companies] = await Promise.all([
    db.query.channel.findMany({ orderBy: [desc(channel.isDefault), asc(channel.displayName)] }),
    db.query.company.findMany({
      columns: { id: true, name: true, slug: true },
      where: eq(company.active, true),
      orderBy: asc(company.createdAt),
    }),
  ]);
  const nameOf = new Map(companies.map((c) => [c.id, c.name]));
  const slugOf = new Map(companies.map((c) => [c.id, c.slug]));
  const numbers = channels.map((ch, i) => ({
    id: ch.phoneNumberId ?? ch.id,
    displayPhoneNumber: ch.phone,
    verifiedName: ch.displayName,
    connection: "DEMO",
    codeVerification: null,
    nameStatus: null,
    newDisplayName: null,
    newNameStatus: null,
    qualityRating: null,
    limitTier: null,
    platformType: null,
    isActive: i === 0,
  }));
  const assignments: Record<string, NumberAssignment | null> = {};
  channels.forEach((ch, i) => {
    assignments[numbers[i].id] = { companyId: ch.companyId, companyName: nameOf.get(ch.companyId) ?? "", companySlug: slugOf.get(ch.companyId) ?? null, legacy: false };
  });
  return { configured: true, permitted: true, numbers, activeId: numbers[0]?.id ?? null, managerUrl: null, assignments, companies, wabaAdmin: true };
}
