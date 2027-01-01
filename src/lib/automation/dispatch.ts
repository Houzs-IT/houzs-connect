import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { actAs } from "@/lib/audit-trail";
import {
  automation as automationTable,
  automationRun as automationRunTable,
  company as companyTable,
  contact as contactTable,
  conversation as conversationTable,
  driverEvent as driverEventTable,
  member as memberTable,
  message as messageTable,
  payment as paymentTable,
  webhookEvent,
} from "@/db/schema";
import { attrs } from "@/lib/format";
import { ensureAutomationRunColumns } from "@/db/ensure-automation-run";
import { bypassReadCache } from "@/db/fresh";
import { removeRepliedEnrollments } from "@/lib/drip";
import { startRun, resumeRun, supersedeRuns, answerStaleTap, type Said } from "./engine";
import { leftUnanswered } from "./idle-run";
import { asGraph } from "./types";
import { PROPOSED_DATE_KEY, pinOrderAttrs } from "./order-pin";
import { serviceLineCandidate } from "./service-line";
import {
  DELIVERY_DATE_HISTORY_KEY,
  applyErpDateEffects,
  parseDeliveryDateHistory,
  proposedDateText,
} from "./delivery-history";
import { applyStageSignal, removeTagsByName } from "./stage-apply";
import { CLEARED_BY_REPLY, isStageSignal } from "./stages";
import { getOrCreateConversation } from "@/lib/whatsapp/transport";
import { takeStopWord } from "@/lib/whatsapp/stop-word";
import { runOcr } from "@/lib/ocr";

export interface ErpWebhookPayload {
  companySlug?: string;
  phone: string;
  name?: string;
  automation?: string; // trigger a specific automation by name (optional)
  attributes?: Record<string, string>;
  /** The ERP's own number for this event, the same when it is sent again (erp-once.ts). */
  requestId?: string;
  /** When the ERP sent it (ISO time). Details older than the saved ones are left out. */
  sentAt?: string;
}

/** The ERP event that only brings a customer's order details up to date and messages nobody. */
const DETAILS_ONLY = "__erp_contact_sync__";
/** Contact attribute: the `sentAt` of the newest details saved. ISO, UTC, so it compares as text. */
export const ERP_DETAILS_AT_KEY = "__erp_details_at";

/** `sentAt` as ISO UTC; null when there is none to go by. A clock that runs ahead must not shut later details out. */
export function detailsTime(sentAt: unknown, now = Date.now()): string | null {
  const t = typeof sentAt === "string" ? Date.parse(sentAt) : NaN;
  return Number.isNaN(t) ? null : new Date(Math.min(t, now)).toISOString();
}

async function resolveCompany(companySlug?: string) {
  const db = getDb();
  return companySlug
    ? await db.query.company.findFirst({ where: eq(companyTable.slug, companySlug) })
    : await db.query.company.findFirst({ orderBy: asc(companyTable.createdAt) });
}

/** The ERP company an order belongs to: its `company_code` ("HOUZS" / "2990"),
 *  else the doc_no prefix of ref_1 ("2990-SO-…" is 2990's). Null = unknown. */
export function orderCompanyCode(attributes?: Record<string, string>): string | null {
  const code = attributes?.company_code?.trim().toUpperCase();
  if (code) return code;
  if (attributes?.ref_1?.trim().startsWith("2990-")) return "2990";
  return null;
}

/**
 * Which Connect company an ERP send runs under.
 *
 * An explicit `companySlug` wins. Without one — the ERP's delivery-planning
 * blasts send none, from either ERP company — the send goes to the order's own
 * company (orderCompanyCode) when that company runs the named automation itself
 * and has it ENABLED: so a 2990 order's "New Delivery Follow-up" runs 2990's
 * copy, from 2990's own number with its `_2990` templates, while a Houzs order
 * keeps running Houzs's. Until the order's company has that automation enabled
 * (and for everything else: contact syncs, service flows, unknown orders) it
 * falls back to the first company, Houzs Century — exactly the old behaviour,
 * so each 2990 flow switches over only when its owner publishes it.
 */
export async function resolveErpCompany(payload: ErpWebhookPayload) {
  if (payload.companySlug) return resolveCompany(payload.companySlug);
  const fallback = await resolveCompany();
  const code = orderCompanyCode(payload.attributes);
  if (!code || !payload.automation || !fallback || code === fallback.code) return fallback;

  const db = getDb();
  const own = await db.query.company.findFirst({
    where: eq(companyTable.code, code),
    orderBy: asc(companyTable.createdAt),
  });
  if (!own || own.id === fallback.id) return fallback;
  const runsIt = await db.query.automation.findFirst({
    where: and(
      eq(automationTable.companyId, own.id),
      eq(automationTable.name, payload.automation),
      eq(automationTable.enabled, true),
      eq(automationTable.triggerType, "WEBHOOK")
    ),
    columns: { id: true },
  });
  return runsIt ? own : fallback;
}

/**
 * ERP → Houzs Connect. Upserts the contact (with order attributes) and fires the
 * matching WEBHOOK-triggered automation, which sends the first WhatsApp message.
 * This is the core seam that replaces Seampify's webhook + Google Apps Script.
 */
export async function handleErpWebhook(
  payload: ErpWebhookPayload,
  /** From erp-once.ts: the event's row exists already; and a last check before anything goes to the customer. */
  once?: { logged: true; beforeSending: () => Promise<void> }
) {
  const db = getDb();
  const company = await resolveErpCompany(payload);
  if (!company) return { ok: false, error: "no company" as const };
  // Audit trail: the ERP's one shared secret, and the staff who pressed Send there (sent_by_email).
  const sentByEmail = payload.attributes?.sent_by_email?.trim().toLowerCase() || null;
  await actAs(db, { kind: "erp", name: "ERP", via: "erp_webhook", companyId: company.id, onBehalfOf: sentByEmail ? { email: sentByEmail } : null });

  const phone = payload.phone.replace(/[^\d]/g, "");

  // A stage signal only moves a tag on a conversation that already exists: no
  // contact upsert, no attribute merge, no run, no new conversation.
  if (isStageSignal(payload.automation)) {
    if (!once) await db.insert(webhookEvent).values({ source: "erp", eventType: payload.automation ?? "stage_signal", payload: payload as object });
    const applied = await applyStageSignal({ companyId: company.id, phone, automation: String(payload.automation).trim() });
    return { ok: true as const, ...applied, runs: [] as string[] };
  }

  // Upsert contact + merge incoming ERP attributes.
  const existing = await db.query.contact.findFirst({
    where: and(eq(contactTable.companyId, company.id), eq(contactTable.phone, phone)),
  });
  const prevAttrs = attrs(existing?.attributes);
  const mergedAttrs: Record<string, unknown> = { ...prevAttrs, ...(payload.attributes ?? {}) };
  // Delivery-date side effects of this webhook (see applyErpDateEffects):
  //  - record the ERP-proposed date into the durable history, but ONLY for an
  //    opener that asks the customer to confirm/amend (DATE_PROPOSAL_AUTOMATIONS);
  //    reminders, driver events and `__erp_contact_sync__` just carry the date
  //    along and must not be recorded. Deduped so a repeat opener is a no-op.
  //  - for Postpone, override {client_delivery_date} (the "original" date it shows)
  //    with the last date the customer was actually told, from that history: the
  //    ERP's single Delivery Date column already holds the NEW date by Send Now
  //    time, so the old date it injects is stale or the wrong column (HC-SO-003885
  //    sent the Sales Exemption Expiry Date). Connect's history — behind the inbox
  //    "Proposed Dates" panel — is the only reliable record of it.
  const dateEffects = applyErpDateEffects({
    automation: payload.automation ?? "",
    attributes: payload.attributes,
    history: parseDeliveryDateHistory(
      (existing?.attributes as Record<string, unknown> | null)?.[DELIVERY_DATE_HISTORY_KEY]
    ),
  });
  if (dateEffects.clientDeliveryDate) mergedAttrs.client_delivery_date = dateEffects.clientDeliveryDate;
  if (dateEffects.history) mergedAttrs[DELIVERY_DATE_HISTORY_KEY] = dateEffects.history;
  // Late details (held up on the way, or sent again) never replace newer ones. A real send
  // still writes its own, as its message names them, but does not turn the time back.
  const sentAt = detailsTime(payload.sentAt);
  const savedAt = prevAttrs[ERP_DETAILS_AT_KEY] ?? "";
  const detailsOnly = payload.automation?.trim() === DETAILS_ONLY;
  if (sentAt && sentAt > savedAt) mergedAttrs[ERP_DETAILS_AT_KEY] = sentAt;
  const contact = existing
    ? (
        await db
          .update(contactTable)
          .set({ attributes: mergedAttrs, name: payload.name ?? existing.name })
          .where(
            and(
              eq(contactTable.id, existing.id),
              // Asked of the row itself: two of them can arrive in the same moment.
              detailsOnly && sentAt ? sql`coalesce(${contactTable.attributes} ->> ${ERP_DETAILS_AT_KEY}::text, '') <= ${sentAt}` : undefined
            )
          )
          .returning()
      )[0]
    : (
        await db
          .insert(contactTable)
          .values({
            companyId: company.id,
            phone,
            name: payload.name ?? null,
            source: "erp",
            attributes: mergedAttrs,
          })
          .returning()
      )[0];

  if (!once) {
    await db.insert(webhookEvent).values({
      source: "erp",
      eventType: payload.automation ?? "order_event",
      payload: payload as object,
    });
  }
  if (!contact && existing && detailsOnly) {
    return { ok: true as const, contactId: existing.id, conversationId: null, triggered: [] as string[], runs: [] as string[], skipped: "newer details are saved already" };
  }

  // The "Action Callback Id" the Sheet/ERP sends: `automation` is the canonical
  // field, but the live Apps Script sometimes flattens it as `attributes.status`.
  const callbackKey = payload.automation ?? payload.attributes?.status;

  // (1) WEBHOOK automations — matched by name. A Service Case leg runs the
  // flow's service-line copy when the company has one enabled, so it sends from
  // the after-sales number; otherwise the named flow, as before (service-line.ts).
  const enabledWebhooks = (name: string | undefined) =>
    db.query.automation.findMany({
      where: and(
        eq(automationTable.companyId, company.id),
        eq(automationTable.enabled, true),
        eq(automationTable.triggerType, "WEBHOOK"),
        ...(name ? [eq(automationTable.name, name)] : [])
      ),
    });
  const serviceName = serviceLineCandidate(payload.automation, payload.attributes);
  const serviceCopies = serviceName ? await enabledWebhooks(serviceName) : [];
  const webhookAutomations =
    serviceCopies.length > 0 ? serviceCopies : await enabledWebhooks(payload.automation);

  // (2) ACTION_CALLBACK automations — matched by the trigger's configured
  // callbackId (Seampify's "Action Callback Id Matches: <id>"). JSON-key match is
  // done in-app since the value lives inside triggerConfig jsonb. keywords is kept
  // as a fallback for older configs that stored a list instead of a single id.
  let callbackAutomations: typeof webhookAutomations = [];
  if (callbackKey) {
    const enabledCallbackAutos = await db.query.automation.findMany({
      where: and(
        eq(automationTable.companyId, company.id),
        eq(automationTable.enabled, true),
        eq(automationTable.triggerType, "ACTION_CALLBACK")
      ),
    });
    callbackAutomations = enabledCallbackAutos.filter((a) => {
      const cfg = (a.triggerConfig ?? {}) as { callbackId?: string; keywords?: string[] };
      if (cfg.callbackId && cfg.callbackId === callbackKey) return true;
      return Array.isArray(cfg.keywords) && cfg.keywords.includes(callbackKey);
    });
  }

  // A given automation is either WEBHOOK or ACTION_CALLBACK (distinct triggerType),
  // so the two sets never overlap.
  const automations = [...webhookAutomations, ...callbackAutomations];

  // ONE live run per automation per customer. An ERP send always starts a run
  // (the operator pressed Send), so unlike the inbound triggers below — which
  // skip while a run is active — it retires whatever earlier run of the same
  // automation is still waiting on this customer, or that run would answer
  // the new send's taps as well (supersedeRuns has the live case).
  // Who pressed "Send Now" in the ERP (attributes.sent_by_email), matched to a
  // Connect staff member by email, so a failed send alerts them (HC-0232).
  // Absent or unknown email (older ERP builds, Sheet) = no sender, as before.
  const senderEmail = payload.attributes?.sent_by_email?.trim().toLowerCase();
  const sender = senderEmail
    ? await db.query.member.findFirst({
        where: and(eq(memberTable.companyId, company.id), sql`lower(${memberTable.email}) = ${senderEmail}`),
        columns: { id: true },
      })
    : undefined;
  const sentByMemberId = sender?.id ?? null;
  if (sentByMemberId) {
    await actAs(db, { kind: "erp", name: "ERP", via: "erp_webhook", companyId: company.id, onBehalfOf: { memberId: sentByMemberId, email: senderEmail } });
  }

  // The order THIS send is about, pinned on each run it starts: the contact's
  // ref_1 / refs_all / amount are overwritten by the next ERP webhook for this
  // phone (another order's send, the half-hourly contact sync), and the run must
  // keep answering for the order its opener named (order-pin.ts).
  const pinned = pinOrderAttrs(payload.attributes);
  // Plus the date(s) this send asks the customer to confirm, when the automation
  // it starts is a confirm/amend opener: the run's thank-you and the thread's
  // line for the tap name THAT date, not whatever the contact holds by then.
  const pinnedFor = (automationName: string) => {
    const proposed = proposedDateText(automationName, payload.attributes);
    return proposed ? { ...pinned, [PROPOSED_DATE_KEY]: proposed } : pinned;
  };

  const runs: string[] = [];
  if (automations.length) await once?.beforeSending();
  for (const a of webhookAutomations) {
    await supersedeRuns(a.id, contact.id, "new ERP send");
    const run = await startRun(a.id, contact.id, { sentByMemberId, pinned: pinnedFor(a.name) });
    if (run) runs.push(run.id);
  }
  // ACTION_CALLBACK: pass the matched callback id so a multi-entry flow starts
  // from the trigger node configured for exactly this callback.
  for (const a of callbackAutomations) {
    await supersedeRuns(a.id, contact.id, "new ERP send");
    const run = await startRun(a.id, contact.id, { callbackId: callbackKey ?? undefined, sentByMemberId, pinned: pinnedFor(a.name) });
    if (run) runs.push(run.id);
  }

  // Resolve the conversation that received the first message.
  let conversationId: string | null = null;
  if (automations[0]) {
    const convo = await getOrCreateConversation(automations[0].channelId, contact.id);
    conversationId = convo.id;
  }

  return {
    ok: true as const,
    contactId: contact.id,
    conversationId,
    triggered: automations.map((a) => a.name),
    runs,
  };
}

export interface DriverEventPayload {
  companySlug?: string;
  phone: string;
  event: "EN_ROUTE" | "ARRIVED" | "DELIVERED" | "FAILED";
  driverName?: string;
  carPlate?: string;
  eta?: string;
  orderRef?: string;
  attributes?: Record<string, string>;
}

// Driver event → the TMS status the customer/ERP should see.
const TMS_STATUS: Record<DriverEventPayload["event"], string> = {
  EN_ROUTE: "Out for delivery",
  ARRIVED: "Driver arrived",
  DELIVERED: "Delivered",
  FAILED: "Delivery failed",
};

/**
 * Driver/TMS event → Connect. A driver marking en-route / arrived / delivered
 * triggers a DRIVER_EVENT automation that messages the customer, and bumps the
 * TMS status (written back to the contact + ERP via the flow's call_rest_api).
 */
export async function handleDriverEvent(payload: DriverEventPayload) {
  const db = getDb();
  const company = await resolveCompany(payload.companySlug);
  if (!company) return { ok: false, error: "no company" as const };

  const phone = payload.phone.replace(/[^\d]/g, "");
  const existing = await db.query.contact.findFirst({
    where: and(eq(contactTable.companyId, company.id), eq(contactTable.phone, phone)),
  });
  if (!existing) return { ok: false, error: "unknown contact" as const };

  const prevAttrs = attrs(existing.attributes);
  const orderRef = payload.orderRef ?? prevAttrs.ref_1 ?? null;

  // Stamp driver + TMS status onto the contact so the flow can interpolate them.
  const mergedAttrs: Record<string, string> = {
    ...prevAttrs,
    ...(payload.attributes ?? {}),
    driver_event: payload.event,
    tms_status: TMS_STATUS[payload.event],
    ...(payload.driverName ? { drivers_name: payload.driverName } : {}),
    ...(payload.carPlate ? { car_plate: payload.carPlate } : {}),
    ...(payload.eta ? { delivery_time: payload.eta } : {}),
  };
  await db
    .update(contactTable)
    .set({ attributes: mergedAttrs })
    .where(eq(contactTable.id, existing.id));

  // Record the driver event (attributed to a DRIVER member if one exists).
  const driver = await db.query.member.findFirst({
    where: and(eq(memberTable.companyId, company.id), eq(memberTable.role, "DRIVER")),
  });
  if (driver) {
    await db.insert(driverEventTable).values({
      driverId: driver.id,
      contactId: existing.id,
      orderRef,
      eventType: payload.event,
      payload: payload as object,
    });
  }

  const automations = await db.query.automation.findMany({
    where: and(
      eq(automationTable.companyId, company.id),
      eq(automationTable.enabled, true),
      eq(automationTable.triggerType, "DRIVER_EVENT")
    ),
  });
  const runs: string[] = [];
  for (const a of automations) {
    const run = await startRun(a.id, existing.id);
    if (run) runs.push(run.id);
  }

  return {
    ok: true as const,
    contactId: existing.id,
    tmsStatus: TMS_STATUS[payload.event],
    triggered: automations.map((a) => a.name),
    runs,
  };
}

/**
 * A customer sent a payment receipt. OCR it, record the Payment against the order,
 * auto-verify when the amount matches the order total, and fire PAYMENT_RECEIVED
 * automations. This is the "auto-capture receipt -> auto-record payment" flow.
 */
export async function handleReceipt(
  conversationId: string,
  receiptText: string,
  mediaUrl?: string
) {
  const db = getDb();
  const convo = await db.query.conversation.findFirst({
    where: eq(conversationTable.id, conversationId),
    with: { contact: true },
  });
  if (!convo) return { ok: false as const, error: "no conversation" };

  const ocr = runOcr(receiptText);
  const a = attrs(convo.contact.attributes);
  // Auto-verify when OCR read an amount that matches what this customer should
  // pay — the balance owed (`amount`) or the full order value (`order_amount`),
  // both RM strings the ERP sends (comma-formatted, so strip separators). NOT
  // `order_total`: that is the ERP's ORDER COUNT (1 / 2 / 3 / 4+), so matching a
  // payment against it auto-verified almost nothing and let a RM1 receipt
  // "match" a single-order delivery.
  const parseRm = (v?: string) => Number(String(v ?? "").replace(/[^\d.]/g, ""));
  const targets = [parseRm(a.amount), parseRm(a.order_amount)].filter((n) => Number.isFinite(n) && n > 0);
  const paid = ocr.amount;
  const verified = paid != null && targets.some((t) => Math.abs(paid - t) < 0.01);

  const [payment] = await db
    .insert(paymentTable)
    .values({
      contactId: convo.contactId,
      conversationId,
      amount: ocr.amount,
      currency: ocr.currency,
      method: ocr.method,
      referenceNo: ocr.reference,
      orderRef: (a.ref_1 as string) ?? null,
      receiptMediaUrl: mediaUrl ?? null,
      ocrRawText: ocr.raw,
      status: verified ? "VERIFIED" : "PENDING",
    })
    .returning();

  const runs: string[] = [];
  const automations = await db.query.automation.findMany({
    where: and(
      eq(automationTable.companyId, convo.contact.companyId),
      eq(automationTable.enabled, true),
      eq(automationTable.triggerType, "PAYMENT_RECEIVED")
    ),
  });
  for (const auto of automations) {
    const run = await startRun(auto.id, convo.contactId);
    if (run) runs.push(run.id);
  }

  return { ok: true as const, paymentId: payment.id, amount: ocr.amount, status: payment.status, verified, runs };
}

/**
 * Customer replied (free text or an interactive button tap). Resume any waiting
 * runs for this contact so the flow sends the corresponding next content.
 */
export async function handleCustomerReply(
  contactId: string,
  input: {
    buttonId?: string;
    tappedWaId?: string;
    /** The customer's own message row for this tap, so the date the tap was
     *  about can be written onto its bubble (engine.ts stampTapDate). */
    inboundMessageId?: string;
    text?: string;
    flow?: { fields: Record<string, string> };
  }
) {
  const db = getDb();
  await ensureAutomationRunColumns(db);
  const waiting = await db.query.automationRun.findMany({
    where: and(
      eq(automationRunTable.contactId, contactId),
      eq(automationRunTable.status, "waiting")
    ),
    orderBy: desc(automationRunTable.updatedAt),
  });
  // Count runs that actually MOVED, not runs that happened to be sitting in
  // `waiting`. handleInboundMessage treats a non-zero result as "this reply has
  // been dealt with" and skips every NEW_INCOMING_MESSAGE automation.
  //
  // A run parked on a Delay node is `waiting` forever — resumeRun matches
  // neither the button nor the text branch for it, and nothing in this app ever
  // wakes it (there is no cron, no queue, no [triggers] in wrangler.toml). With
  // the old `return waiting.length`, one such run meant that contact's every
  // future message counted as handled: they were silently muted for good, with
  // nothing on screen to show it.
  //
  // One reply answers ONE question: the most recently asked one that the reply
  // fits (the list is newest-updated first; a run whose wait the reply cannot
  // satisfy returns false without moving and the next one is tried). Feeding
  // the same tap to every waiting run meant two flows waiting on the same
  // customer — a Delivery opener and a Postpone, say — both took it, and each
  // sent its next prompt (2026-10-07; the same-automation case is prevented
  // earlier, by supersedeRuns on the ERP send).
  //
  // A tap also names the message it was on (WhatsApp context.id). Once that
  // message is a run's question, no OTHER run's question may take the tap: a
  // customer with two orders who taps Confirm on the older order's message must
  // not move the newer order's run. A run with no recorded question (waiting
  // since before askedMessageId existed) stays eligible.
  const tapped =
    input.buttonId != null && input.tappedWaId
      ? await db.query.message.findFirst({ where: eq(messageTable.waMessageId, input.tappedWaId), columns: { id: true } })
      : undefined;
  const askedOf = (c: unknown) => (c && typeof c === "object" && "askedMessageId" in c ? c.askedMessageId : null);
  const eligible = tapped
    ? waiting.filter((r) => askedOf(r.context) == null || askedOf(r.context) === tapped.id)
    : waiting;
  let advanced = 0;
  for (const run of eligible) {
    if (await resumeRun(run.id, input)) {
      advanced++;
      break;
    }
  }
  // A tap nothing took, on a message whose run a NEWER send has since replaced
  // (the customer scrolled up and tapped the old date's button). It is rightly
  // not counted — the new date was never the one on that message — but in the
  // thread it is a bare "Confirm Date" bubble under the newer opener and reads
  // as a confirmation of the new date. Mark it on the replaced run so the thread
  // says which message, and which date, it was (progress.ts "stale_tap"), and
  // tell the customer the date has moved (engine.ts answerStaleTap). A tap
  // answered that way counts as dealt with: no welcome / away message on top.
  if (advanced === 0 && tapped && input.buttonId != null) {
    const replaced = await db.query.automationRun.findFirst({
      where: and(
        eq(automationRunTable.contactId, contactId),
        eq(automationRunTable.status, "superseded"),
        sql`${automationRunTable.context} ->> 'askedMessageId' = ${tapped.id}`
      ),
      columns: { id: true },
    });
    if (replaced && (await answerStaleTap(replaced.id, input.buttonId, input.inboundMessageId))) advanced++;
  }
  return advanced;
}

/**
 * A flow that switches a customer's marketing off or on. The switch is on the customer,
 * and a campaign can go out from any number of the company, so STOP must be heard on
 * any of them (the privacy page promises it).
 */
const keepsConsent = (graph: unknown) => asGraph(graph).nodes.some((n) => n.type === "opt_out" || n.type === "opt_in");

/**
 * A customer message arrived (from the DEMO simulator or a real Meta webhook). Resume
 * any waiting runs first; if none moved, start the NEW_INCOMING_MESSAGE automations of
 * the number it arrived on (Seampify's "customer messages us -> a flow fires").
 * Keyword/callback matching lives inside each flow's trigger/router nodes.
 *
 * Returns three counts. `resumed`: waiting runs the message moved. `started`: flows
 * that ran because of it. `taken`: the started flows that then did something for the
 * customer, or are holding the conversation (idle-run.ts). A caller asking "did an
 * automation deal with this message?" wants `resumed` and `taken`, never `started`:
 * the Delivery Lock starts on every message to its number and nearly always ends
 * having only checked its two conditions. Counting that as dealt with switched the
 * welcome / away reply and auto-assignment off for every customer of a company that
 * has the Lock on (found 2026-12-27). A STOP or START that was acted on without a flow
 * (whatsapp/stop-word.ts) is `taken` too.
 */
export async function handleInboundMessage(
  contactId: string,
  input: {
    buttonId?: string;
    tappedWaId?: string;
    /** The customer's own message row for this tap, so the date the tap was
     *  about can be written onto its bubble (engine.ts stampTapDate). */
    inboundMessageId?: string;
    text?: string;
    flow?: { fields: Record<string, string> };
    /** A reaction to one of our messages: a sign of life, but no flow starts on it or takes it as its answer. */
    reaction?: boolean;
  },
  /**
   * The number the message arrived on (channel id). A flow is bound to one number
   * and answers from it, so only that number's flows start: a customer writing to
   * the service number must not start the delivery number's Lock, which opened an
   * empty conversation on the delivery number and could answer from it (2026-12-27).
   * A run that is already waiting still takes the answer whichever number it came on.
   * One kind of flow listens on all of them: the one that switches marketing off and
   * on (keepsConsent). It answers in the chat the customer wrote in.
   * null = not known (a script with no channel in hand): every enabled flow of the
   * company, as before.
   */
  channelId: string | null
) {
  const db = getDb();
  await ensureAutomationRunColumns(db);
  // A reply drops the contact from any drip whose last-sent step is marked
  // remove-after-replied. Best-effort: a reply must never fail on this.
  await removeRepliedEnrollments(db, contactId).catch(() => {});
  // Persist what the customer just sent so a NEW_INCOMING_MESSAGE guard can
  // branch on it — resumeRun stores neither. last_button carries a tap (the
  // Delivery Lock reads it); last_message carries the text LOWERCASED for
  // keyword routing like opt-out (the raw text is on the message row). A late
  // tap/keyword after a flow completes starts no waiting run to carry it.
  //
  // last_button is THIS message's tap only, cleared by anything else: left in
  // place, one late Amend tap made the Delivery Lock re-send the locked message
  // on every later text, photo or form from that customer (HC-0189,
  // HC-SO-013107, 2026-10-30).
  //
  // The flows this message starts read it from `said`, not from the contact: a voice
  // note after STOP was read as STOP once more, and of two messages sent together the
  // second replaces the STOP of the first before its flow has looked.
  const said: Said = { last_button: input.buttonId ?? "", last_message: (input.text ?? "").toLowerCase().trim() };
  const c = await db.query.contact.findFirst({ where: eq(contactTable.id, contactId) });
  if (c) {
    const merged = { ...attrs(c.attributes) };
    if (input.buttonId) merged.last_button = input.buttonId;
    else delete merged.last_button;
    if (input.text) merged.last_message = said.last_message;
    await db.update(contactTable).set({ attributes: merged }).where(eq(contactTable.id, contactId));
    // The customer answered: "No Response" is no longer true. Best-effort.
    await removeTagsByName(c.companyId, contactId, CLEARED_BY_REPLY).catch(() => {});
  }
  if (input.reaction) return { resumed: 0, started: 0, taken: 0 };
  // Ahead of the flows: STOP is no answer to a question one of them is waiting on, and
  // one with an opt-out step would answer it a second time.
  if (c && channelId && (await takeStopWord(db, { contactId, companyId: c.companyId, channelId }, input))) {
    return { resumed: 0, started: 0, taken: 1 };
  }
  const resumed = await handleCustomerReply(contactId, input);
  if (resumed > 0) return { resumed, started: 0, taken: 0 };

  const contact = await db.query.contact.findFirst({
    where: eq(contactTable.id, contactId),
  });
  if (!contact) return { resumed: 0, started: 0, taken: 0 };
  const autos = (
    await db.query.automation.findMany({
      where: and(
        eq(automationTable.companyId, contact.companyId),
        eq(automationTable.enabled, true),
        eq(automationTable.triggerType, "NEW_INCOMING_MESSAGE")
      ),
    })
  ).filter((a) => channelId == null || a.channelId === channelId || keepsConsent(a.graph));
  let started = 0;
  let taken = 0;
  for (const a of autos) {
    // Don't stack a second concurrent run of the same automation on this contact.
    const active = await db.query.automationRun.findFirst({
      where: and(
        eq(automationRunTable.automationId, a.id),
        eq(automationRunTable.contactId, contactId),
        // A paused run (paused from the Service panel) still counts: pausing
        // must not let the same flow start over on the next message.
        // The STOP / START flow still at work is on the message before this one: that
        // does not count, or a STOP sent right behind it is lost.
        inArray(automationRunTable.status, keepsConsent(a.graph) ? ["waiting", "paused"] : ["running", "waiting", "paused"])
      ),
    });
    if (active) continue;
    const run = await startRun(a.id, contactId, { said, channelId: channelId === a.channelId ? null : channelId });
    if (!run) continue;
    started++;
    // startRun hands back the row as it was inserted; what the run went on to do
    // is only on the row now. A run that cannot be read back counts as having taken
    // the message: staying quiet is the mistake that costs the customer nothing, and
    // the flows still to start must not be lost to it.
    const after = await db.query.automationRun
      .findFirst({
        columns: { status: true, log: true },
        where: and(eq(automationRunTable.id, run.id), bypassReadCache()),
      })
      .catch(() => undefined);
    if (!after || !leftUnanswered(after.status, after.log)) taken++;
  }
  return { resumed: 0, started, taken };
}

/**
 * A tag was added to a contact (manually in the inbox, or by a flow's Add Tag
 * node). Fire the company's enabled TAG_ADDED automations whose trigger is
 * configured for this tag (empty keyword list = any tag). This is the dispatch
 * seam for Seampify's "When A Tag is Added" trigger, which previously had no
 * runtime path. Guards against stacking a second concurrent run per automation.
 */
export async function handleTagAdded(
  companyId: string,
  contactId: string,
  tagName: string
) {
  const db = getDb();
  const autos = await db.query.automation.findMany({
    where: and(
      eq(automationTable.companyId, companyId),
      eq(automationTable.enabled, true),
      eq(automationTable.triggerType, "TAG_ADDED")
    ),
  });
  let started = 0;
  for (const a of autos) {
    const cfg = (a.triggerConfig ?? {}) as { keywords?: string[] };
    const keywords = Array.isArray(cfg.keywords) ? cfg.keywords : [];
    // Empty keyword list = fire on any tag; otherwise only the configured tags.
    if (keywords.length > 0 && !keywords.includes(tagName)) continue;
    const active = await db.query.automationRun.findFirst({
      where: and(
        eq(automationRunTable.automationId, a.id),
        eq(automationRunTable.contactId, contactId),
        // A paused run (paused from the Service panel) still counts: pausing
        // must not let the same flow start over on the next message.
        inArray(automationRunTable.status, ["running", "waiting", "paused"])
      ),
    });
    if (active) continue;
    const run = await startRun(a.id, contactId, { tag: tagName });
    if (run) started++;
  }
  return started;
}
