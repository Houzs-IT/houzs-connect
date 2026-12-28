// A WhatsApp the Houzs TMS asks for, with its own key on POST /api/webhooks/erp. The
// TMS asks again every 15 minutes until it hears that WhatsApp took the message, so:
//   - the answer (`sends`) is what WhatsApp said, never a guess;
//   - one requestId is sent at most once: the row is claimed before anything is sent,
//     and only a request that surely did not go may be claimed again;
//   - a message is filled from its own request only. Several for one delivery man come
//     at the same moment, so nothing of a parcel is saved on the contact, and no run
//     replaces another (no supersedeRuns here).
// The contract is the TMS's docs/connect-contract.md. Test: scripts/smoke-tms-webhook.mjs.

import { and, eq, sql } from "drizzle-orm";
import { getDb, type DB } from "@/db/client";
import { ensureTmsRequest } from "@/db/ensure-tms-request";
import { bypassReadCache } from "@/db/fresh";
import { automation as automationTable, contact as contactTable, webhookEvent } from "@/db/schema";
import { actAs } from "@/lib/audit-trail";
import { isLive } from "@/lib/whatsapp/cloud-api";
import { withSendReceipt, type SendReceipt } from "@/lib/whatsapp/send-receipt";
import { getOrCreateConversation } from "@/lib/whatsapp/transport";
import { resolveErpCompany } from "./dispatch";
import { startRun } from "./engine";
import { tmsFlowValues } from "./tms-flows";

/** ok: true = WhatsApp gave a message id, false = surely not sent, null = not known. */
type TmsSend = { ok: boolean | null; messageId: string | null; text: string | null; reason: string | null };
type TmsAnswer = { status: number; body: { ok: boolean; sends?: TmsSend[]; error?: string } };
type TmsRequest = { requestId: string; automation: string; phone: string; name: string | null; attributes: Record<string, string> };

const MAX_REQUEST_ID = 200;
const NOT_KNOWN = "It is not known whether WhatsApp took this message, so it is not sent again. Check the chat in Houzs Connect.";
const DEMO = "Houzs Connect is in DEMO mode: the message is only in its inbox, nothing was sent to WhatsApp.";

const refuse = (status: number, error: string): TmsAnswer => ({ status, body: { ok: false, error } });
const words = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function readRequest(raw: unknown): TmsRequest | TmsAnswer {
  if (typeof raw !== "object" || raw === null) return refuse(400, "invalid json");
  const body = raw as Record<string, unknown>;
  const automation = words(body.automation);
  if (!automation) return refuse(400, "automation required");
  const needed = tmsFlowValues(automation);
  if (!needed) return refuse(403, "this key may only send the TMS's messages");
  const requestId = words(body.requestId);
  if (!requestId || requestId.length > MAX_REQUEST_ID) return refuse(400, "requestId required");
  const phone = words(body.phone).replace(/\D/g, "");
  if (!phone) return refuse(400, "phone required");
  const attributes: Record<string, string> = {};
  for (const [key, value] of Object.entries((body.attributes as object | null | undefined) ?? {})) attributes[key] = words(value);
  const missing = needed.filter((key) => !attributes[key]);
  if (missing.length) return refuse(400, `missing in attributes: ${missing.join(", ")}`);
  return { requestId, automation, phone, name: words(body.name) || null, attributes };
}

const rowsOf = async <T>(db: DB, q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as T[];

/** Take the request for sending, in one statement, so of two at the same moment one gets it. */
async function claim(db: DB, requestId: string): Promise<boolean> {
  const rows = await rowsOf(db, sql`
    insert into "connect"."tms_request" as t (request_id, state) values (${requestId}, 'sending')
    on conflict (request_id) do update set state = 'sending', sends = '[]'::jsonb, updated_at = now()
      where t.state = 'not_sent' or (t.state = 'demo' and ${isLive()})
    returning request_id`);
  return rows.length > 0;
}

async function answered(db: DB, requestId: string): Promise<TmsAnswer> {
  const [row] = await rowsOf<{ sends: TmsSend[] }>(db, sql`select sends from "connect"."tms_request" where request_id = ${requestId} and ${bypassReadCache()}`);
  return answer(row?.sends.length ? row.sends : [{ ok: null, messageId: null, text: null, reason: NOT_KNOWN }]);
}

const answer = (sends: TmsSend[]): TmsAnswer => ({ status: 200, body: { ok: sends.every((s) => s.ok === true), sends } });

function toSend(r: SendReceipt): TmsSend {
  const text = r.text;
  if (r.waMessageId) return { ok: true, messageId: r.waMessageId, text, reason: null };
  if (r.ok === true) return { ok: false, messageId: null, text, reason: DEMO };
  return { ok: r.surelyNotSent ? false : null, messageId: null, text, reason: r.reason ?? NOT_KNOWN };
}

function stateOf(receipts: SendReceipt[], sends: TmsSend[]): string {
  if (sends.some((s) => s.ok === null)) return "unknown";
  // One of several went: asking again would send that one twice.
  if (sends.some((s) => s.ok === true)) return "sent";
  return receipts.some((r) => r.ok === true) ? "demo" : "not_sent";
}

/** The chat this message goes in. Several requests for a new number make one contact and one chat. */
async function openChat(db: DB, companyId: string, channelId: string, { phone, name }: TmsRequest) {
  await db.insert(contactTable).values({ companyId, phone, name, source: "tms", attributes: {} }).onConflictDoNothing();
  return db.transaction(async (tx) => {
    const [contact] = await tx
      .select({ id: contactTable.id, blocked: contactTable.blocked })
      .from(contactTable)
      .where(and(eq(contactTable.companyId, companyId), eq(contactTable.phone, phone)))
      .for("update");
    const chat = contact.blocked ? null : await getOrCreateConversation(channelId, contact.id, tx);
    return { contactId: contact.id, conversationId: chat?.id ?? null };
  });
}

/** Start the flow. Returns why nothing could be sent, or null. */
async function run(db: DB, request: TmsRequest): Promise<string | null> {
  const { automation: name, attributes } = request;
  const company = await resolveErpCompany({ phone: request.phone, automation: name, attributes });
  if (!company) return "no company";
  await actAs(db, { kind: "erp", name: "TMS", via: "tms_webhook", companyId: company.id });
  await db.insert(webhookEvent).values({ source: "tms", eventType: name, payload: request });
  const flow = await db.query.automation.findFirst({
    where: and(eq(automationTable.companyId, company.id), eq(automationTable.name, name), eq(automationTable.enabled, true), eq(automationTable.triggerType, "WEBHOOK")),
  });
  if (!flow) return `the flow "${name}" is not switched on in Houzs Connect`;
  const chat = await openChat(db, company.id, flow.channelId, request);
  if (!chat.conversationId) return "this number is blocked in Houzs Connect";
  await startRun(flow.id, chat.contactId, { own: { name: request.name, attributes }, conversationId: chat.conversationId });
  return null;
}

export async function handleTmsWebhook(raw: unknown): Promise<TmsAnswer> {
  const request = readRequest(raw);
  if ("status" in request) return request;
  const { requestId } = request;
  const db = getDb();
  await ensureTmsRequest(db);
  if (!(await claim(db, requestId))) return answered(db, requestId);

  const { value: why, sends: receipts } = await withSendReceipt(() =>
    run(db, request).catch((e: unknown) => {
      console.error("[webhooks/tms] stopped:", requestId, e);
      return "Houzs Connect could not send it just now";
    })
  );
  const sends = receipts.map(toSend);
  // Not written down: the row stays "sending", so it is never sent again. What is known is still answered.
  await db.execute(sql`
    update "connect"."tms_request" set state = ${stateOf(receipts, sends)}, sends = ${JSON.stringify(sends)}::jsonb, updated_at = now()
    where request_id = ${requestId}`).catch((e) => console.error("[webhooks/tms] outcome not stored:", requestId, e));
  // Nothing was handed to WhatsApp at all: say why, and the next request tries again.
  if (!sends.length) return { status: 409, body: { ok: false, sends, error: why ?? "the flow sent no message" } };
  return answer(sends);
}
