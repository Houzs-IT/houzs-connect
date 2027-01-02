// What is done with one WhatsApp delivery: save each customer message, keep its file, read a
// payment slip, and let the flows or the automatic reply answer it. The webhook runs it
// straight after answering Meta; a delivery that broke off is run again by pick-up.ts, and one
// kept during maintenance is run by system-upgrade/put-back.ts.
//
// Running it twice must never answer a customer twice, so each message leaves a mark on its
// delivery's own row (webhook_event.payload._work, by WhatsApp's id of the message):
//   saved  the message and its unread count are in the chat (same transaction as the mark);
//   flows  set just BEFORE the flows and the automatic reply run, by one process only. Whoever
//          finds it set does not run them: the customer may have been answered;
//   answered  (pictures and documents) the customer's part is over; only reading the file as a
//          payment slip is left, which sends nothing and may be run again;
//   done   all of it ran.

import { and, eq, gt, notInArray, or, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { contact as contactTable, conversation as conversationTable, message as messageTable, payment as paymentTable } from "@/db/schema";
import { attrs } from "@/lib/format";
import { intakeReceipt } from "@/lib/receipt-intake";
import { handleInboundMessage } from "@/lib/automation/dispatch";
import { askToType } from "@/lib/automation/ask-to-type";
import { maybeAutoReply } from "@/lib/auto-reply/run";
import { autoAssignConversation } from "@/lib/assignment/auto-assign";
import { loadRoutingTable, pickInboundChannel } from "./channels";
import { applyDeliveryStatus } from "./delivery-status";
import type { StatusError } from "./failed-status";
import { MEDIA_TYPE, describeNonText, isAlbumNotice } from "./inbound-text";
import { storeInboundMedia } from "./store-inbound-media";
import { getOrCreateConversation, recordInboundOnce } from "./transport";

export interface WaValue {
  metadata?: { phone_number_id?: string };
  // A sender is identified by wa_id (a phone number) OR, since WhatsApp
  // usernames shipped, by user_id ("MY.3816205081852835") with NO phone number
  // anywhere in the payload. Both shapes arrive on the same webhook.
  contacts?: {
    wa_id?: string;
    user_id?: string;
    profile?: { name?: string; username?: string };
  }[];
  messages?: Array<{
    from?: string;
    from_user_id?: string;
    id: string;
    /** When the customer sent it, in whole seconds. */
    timestamp?: string;
    type: string;
    text?: { body: string };
    // A customer sending a payment slip arrives as an image: no text, just a
    // media id to fetch from the Graph API (plus an optional caption).
    image?: { id?: string; mime_type?: string; caption?: string };
    document?: { id?: string; mime_type?: string; filename?: string; caption?: string };
    interactive?: {
      button_reply?: { id: string; title: string };
      list_reply?: { id: string; title: string };
      // A WhatsApp Flow (form) submission: response_json is a JSON string of the
      // collected { field_key: value } pairs.
      nfm_reply?: { response_json?: string; name?: string };
    };
    // A quick-reply button tapped on an approved TEMPLATE arrives top-level with
    // type "button" — NOT as interactive.button_reply. Without this, Confirm /
    // Amend taps on a delivery/amend opener (the only way those first messages can
    // be sent business-initiated) are dropped and the run never resumes.
    button?: { payload?: string; text?: string };
    audio?: { id?: string; mime_type?: string; voice?: boolean };
    video?: { id?: string; mime_type?: string; caption?: string };
    sticker?: { id?: string; mime_type?: string; animated?: boolean };
    location?: { latitude?: number; longitude?: number; name?: string; address?: string };
    contacts?: Array<{ name?: { formatted_name?: string }; phones?: Array<{ phone?: string; wa_id?: string }> }>;
    reaction?: { message_id?: string; emoji?: string };
    // With type "unsupported": what WhatsApp would not pass on.
    unsupported?: { type?: string };
    // Set when the customer swipe-replied to a message: `id` is its wamid.
    context?: { id?: string };
  }>;
  statuses?: Array<{ id: string; status: string; errors?: StatusError[] }>;
}

type WaMessage = NonNullable<WaValue["messages"]>[number];
export type WaEntry = { changes?: { value?: WaValue }[] };

type Step = "saved" | "flows" | "answered" | "done";

/** Why a person has to look at a delivery, as stored after "check:" on its row. */
export type CheckReason =
  /** The flows or the automatic reply had begun: the customer may or may not have been answered. */
  | "maybe-answered"
  /** In the chat, and deliberately not answered automatically: too late, or the chat went on. */
  | "not-answered"
  /** It was tried several times and did not get through. */
  | "gave-up"
  /** In the chat and answered, but the picture could not be put into Payments. */
  | "slip-not-read"
  /** Found days later: not run again at all. */
  | "too-old";

/** An automatic answer later than this would surprise the customer. */
export const ANSWER_WITHIN_MS = 20 * 60_000;

export type Delivery = {
  /** The delivery's row; null when it could not be written, and then there is nothing to mark or pick up. */
  eventId: string | null;
  entries: WaEntry[];
  routing: Awaited<ReturnType<typeof loadRoutingTable>>;
  /**
   * Not run straight after it arrived: when it did, and the marks an earlier run left. `kept` (during
   * maintenance, in order of arrival): the flows run however late, as a tap answers a question we asked;
   * only the welcome or away message does not. Otherwise it broke off, and a late one is left to a person.
   */
  again?: { at: Date; marks: Record<string, string>; kept: boolean };
};

/**
 * The time the chat shows for a message saved later: when it arrived, or when the customer wrote it if WhatsApp
 * brought it much later. `place` keeps the messages of one delivery in their order.
 */
function keptAt(arrived: Date, timestamp: string | undefined, place: number): Date {
  const wrote = Number(timestamp) * 1000;
  return new Date((wrote > 0 && arrived.getTime() - wrote > 60_000 ? wrote : arrived.getTime()) + place);
}

const mark = (db: Pick<DB, "execute">, eventId: string | null, waId: string, step: Step) =>
  eventId
    ? db.execute(sql`
        update connect.webhook_event
        set payload = jsonb_set(case when payload ? '_work' then payload else payload || '{"_work":{}}'::jsonb end,
          array['_work', ${waId}::text], to_jsonb(${step}::text))
        where id = ${eventId}`)
    : Promise.resolve();

/** saved -> flows, for one caller only. An error here leaves it "saved", so it is safe to try again. */
async function takeFlows(db: DB, eventId: string | null, waId: string): Promise<boolean> {
  if (!eventId) return true;
  const rows = (await db.execute(sql`
    update connect.webhook_event
    set payload = jsonb_set(payload, array['_work', ${waId}::text], '"flows"'::jsonb)
    where id = ${eventId} and payload->'_work'->>${waId}::text = 'saved'
    returning id`)) as unknown as { id: string }[];
  return rows.length > 0;
}

/** Another delivery of the same message owns it: that one finished it, or is marked and is picked up itself. */
async function ownedByAnother(db: DB, eventId: string, waId: string, at: Date): Promise<boolean> {
  const has = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: waId }] } }] }] });
  const rows = (await db.execute(sql`
    select 1 from connect.webhook_event
    where source in ('whatsapp', 'whatsapp-check', 'whatsapp-held') and id <> ${eventId} and now() is not null
      and created_at between ${at.toISOString()}::timestamptz - interval '1 day' and ${at.toISOString()}::timestamptz + interval '2 days'
      and payload @> ${has}::jsonb
      and (payload->'_work'->>${waId}::text is not null or event_type like 'handled:%message(s)%')
    limit 1`)) as unknown as unknown[];
  return rows.length > 0;
}

/** What a message says, in the shapes the inbox and the flows take it in. */
function readMessage(m: WaMessage) {
  // An interactive reply's id, or a template quick-reply's payload (its
  // text if no payload was set — an empty payload falls through to it).
  const buttonId =
    m.interactive?.button_reply?.id ??
    m.interactive?.list_reply?.id ??
    (m.button?.payload || m.button?.text);
  // A WhatsApp Flow (form) submission arrives as interactive.nfm_reply with
  // the collected fields JSON-encoded in response_json.
  const flowReply = m.interactive?.nfm_reply;
  const flowFields: Record<string, string> | null = flowReply?.response_json
    ? (() => {
        try {
          const obj = JSON.parse(flowReply.response_json!) as Record<string, unknown>;
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(obj)) {
            if (k === "flow_token") continue; // Meta's bookkeeping, not a field
            if (v != null) out[k] = String(v);
          }
          return out;
        } catch {
          return null;
        }
      })()
    : null;
  const media = m.image ?? m.document ?? m.video ?? m.audio ?? m.sticker;
  const caption = m.image?.caption ?? m.document?.caption ?? m.video?.caption;
  const isMedia = m.type === "image" || m.type === "document";
  const mediaType = MEDIA_TYPE[m.type];
  const text =
    m.text?.body ??
    m.interactive?.button_reply?.title ??
    m.interactive?.list_reply?.title ??
    m.button?.text ??
    (flowFields ? "[form submitted]" : null) ??
    caption ??
    (isMedia ? "[attachment]" : "");

  // A button tap also carries `context` (the template it was on), so the
  // quote is kept for typed replies and media only — otherwise every
  // Confirm / Amend tap would draw the opener above it.
  const replyTo = !buttonId && !flowFields ? m.context?.id : undefined;

  // What the inbox stores for a picture or file, reused below to secure our
  // own R2 copy once the message row exists. A document keeps its real
  // filename so the thread and the download offer it back by that name.
  const mediaPayload = media?.id
    ? {
        mediaId: media.id,
        mimeType: media.mime_type,
        ...(m.document?.filename ? { fileName: m.document.filename } : {}),
        ...(replyTo ? { replyTo } : {}),
      }
    : null;
  return { buttonId, flowFields, media, caption, isMedia, mediaType, text, replyTo, mediaPayload };
}

type Parts = ReturnType<typeof readMessage>;

/** The inbox's own copy of the message. Null: another copy of this delivery saved it. */
async function saveMessage(
  db: DB,
  d: Delivery,
  m: WaMessage,
  p: Parts,
  channel: { id: string; companyId: string },
  name: string | null,
  place: number
) {
  // Keep a phone number as digits (that is the key contacts are stored by
  // and the value Cloud API takes back as `to`); keep a user id verbatim,
  // because stripping its non-digits would destroy the identifier.
  const phone = m.from ? m.from.replace(/[^\d]/g, "") : m.from_user_id!;
  const [contact] = await db
    .insert(contactTable)
    .values({ companyId: channel.companyId, phone, name, source: "whatsapp" })
    .onConflictDoUpdate({
      target: [contactTable.companyId, contactTable.phone],
      set: { phone }, // no-op keep; forces the existing row to be returned
    })
    .returning();
  const convo = await getOrCreateConversation(channel.id, contact.id);
  // Flows still get `text` exactly as before: a sticker or a reaction is
  // not an answer to "why do you want to postpone?".
  const inbound = await recordInboundOnce(
    convo.id,
    p.text || describeNonText(m),
    {
      waMessageId: m.id || null,
      ...(d.again ? { at: keptAt(d.again.at, m.timestamp, place) } : {}),
      type: p.mediaType ?? (p.buttonId || p.flowFields ? "INTERACTIVE" : "TEXT"),
      interactivePayload: p.flowFields
        ? { kind: "flow_reply", fields: p.flowFields }
        : p.buttonId
          ? { tapped: p.buttonId }
          : m.reaction?.message_id
            ? // Which message it is on: the thread draws it there (whatsapp/reactions.ts).
              { reactsTo: m.reaction.message_id, emoji: m.reaction.emoji ?? null }
            : p.mediaPayload ?? (p.replyTo ? { replyTo: p.replyTo } : undefined),
    },
    async (tx) => (m.id ? mark(tx, d.eventId, m.id, "saved") : undefined)
  );
  return inbound && { inbound, convo, contact };
}

/** A message this delivery saved before it broke off, with its chat and customer. */
async function savedMessage(db: DB, waId: string) {
  const row = await db.query.message.findFirst({
    where: and(eq(messageTable.waMessageId, waId), eq(messageTable.direction, "IN"), bypassReadCache()),
    with: { conversation: { with: { contact: true } } },
  });
  return row ? { inbound: row, convo: row.conversation, contact: row.conversation.contact } : null;
}

type Saved = { inbound: typeof messageTable.$inferSelect; convo: typeof conversationTable.$inferSelect; contact: typeof contactTable.$inferSelect };

/**
 * Our own copy of the file, and the payment a slip becomes. Run again, only what is missing is done.
 * `slip` is the reading, still going on: the customer's answer does not wait for it, "done" does.
 */
async function keepFile(db: DB, s: Saved, p: Parts, companyId: string, again: boolean): Promise<{ slip: Promise<void> }> {
  // Keep our own copy of the customer's media so the thread can still show
  // it after Meta drops the original (~30-day retention). Best-effort: a
  // failure leaves the message with its Meta mediaId, which the serve route
  // still tries.
  const stored = !!(s.inbound.interactivePayload as { r2Key?: string } | null)?.r2Key;
  if (p.mediaPayload && !stored) {
    try {
      const file = await storeInboundMedia({
        mediaId: p.mediaPayload.mediaId,
        companyId,
        conversationId: s.convo.id,
        messageId: s.inbound.id,
      });
      if (file) {
        await db
          .update(messageTable)
          .set({ interactivePayload: { ...p.mediaPayload, r2Key: file.r2Key, size: file.size } })
          .where(eq(messageTable.id, s.inbound.id));
      }
    } catch (e) {
      console.error("INBOUND_MEDIA_PERSIST_FAIL", e);
    }
  }
  if (!p.isMedia) return { slip: Promise.resolve() };
  if (again && p.media?.id) {
    const known = await db.query.payment.findFirst({
      columns: { id: true },
      where: and(eq(paymentTable.receiptMediaUrl, `whatsapp-media:${p.media.id}`), bypassReadCache()),
    });
    if (known) return { slip: Promise.resolve() };
  }
  // An image may be a payment slip — or a poster, a product photo, a
  // chat screenshot. Claude reads it and only a picture showing a paid
  // amount becomes a payment to check (lib/receipt-intake.ts).
  const slip = intakeReceipt({
    contactId: s.contact.id,
    conversationId: s.convo.id,
    orderRef: (attrs(s.contact.attributes).ref_1 as string) ?? null,
    mediaId: p.media?.id ?? null,
    caption: p.caption ?? null,
  });
  // Failing before anybody waits for it is no crash: whoever waits below still gets the error.
  slip.catch(() => {});
  return { slip };
}

/** Nobody has written in this chat since: not the customer, and no colleague. */
async function stillCurrent(db: DB, s: Saved, at: Date, sameDelivery: string[]): Promise<boolean> {
  const newer = await db.query.message.findFirst({
    columns: { id: true },
    where: and(
      eq(messageTable.conversationId, s.convo.id),
      gt(messageTable.createdAt, at),
      or(eq(messageTable.direction, "IN"), eq(messageTable.isBot, false)),
      sameDelivery.length ? or(sql`${messageTable.waMessageId} is null`, notInArray(messageTable.waMessageId, sameDelivery)) : undefined,
      bypassReadCache()
    ),
  });
  return !newer;
}

async function giveOwner(db: DB, s: Saved, companyId: string): Promise<void> {
  if (s.convo.assignedAgentId) return;
  await autoAssignConversation(db, { companyId, conversationId: s.convo.id }).catch((e) => console.error("AUTO_ASSIGN_FAIL", e));
}

/** The flows, then the automatic reply and an owner for what no flow took. Once per message, see takeFlows. */
async function answerMessage(db: DB, s: Saved, m: WaMessage, p: Parts, channel: { id: string; companyId: string }, late: boolean): Promise<void> {
  const reaction = m.type === "reaction";
  const flows = await handleInboundMessage(
    s.contact.id,
    p.flowFields
      ? { flow: { fields: p.flowFields } }
      : p.buttonId
        ? { buttonId: p.buttonId, tappedWaId: m.context?.id, inboundMessageId: s.inbound.id }
        : reaction
          ? { reaction }
          : { text: p.text },
    // Only the flows of the number this arrived on start (dispatch.ts).
    channel.id
  );

  // The company's welcome / away message — only when no automation took
  // this message. `taken`, not `started`: a guard flow that ran, checked its
  // conditions and ended without a word took nothing (dispatch.ts). Words
  // typed while a flow waits for a button tap are taken by nobody either:
  // a person has to read them, so the chat gets an owner below. They can get
  // the away message, and the welcome only once the flow's question is older
  // than the quiet hours (auto-reply/decide.ts). A reaction gets neither: it is
  // nobody writing in. It does get an owner: a thumbs-up on "please confirm
  // your delivery date" is an answer only a person can read. Never allowed to
  // fail the delivery: the customer's message is already saved.
  //
  // A voice note or the like, sent where a flow waits for a typed answer, gets
  // "please type your answer" in its place (automation/ask-to-type.ts).
  if (flows.resumed === 0 && flows.taken === 0) {
    const askedToType = !late && await askToType(db, {
      contactId: s.contact.id,
      conversationId: s.convo.id,
      inboundMessageId: s.inbound.id,
      type: m.type,
    }).catch((e) => {
      console.error("ASK_TO_TYPE_FAIL", e);
      return false;
    });
    if (!late && !reaction && !askedToType) {
      await maybeAutoReply(db, {
        conversationId: s.convo.id,
        companyId: channel.companyId,
        inboundMessageId: s.inbound.id,
      }).catch((e) => console.error("AUTO_REPLY_FAIL", e));
    }
    // This inbound is human-bound — no automation took it — so give the
    // thread an owner if the company has auto-assignment on and nobody owns
    // it yet (the first non-bot inbound). Off by default; never fails the
    // delivery, which is already saved. See lib/assignment/auto-assign.ts.
    await giveOwner(db, s, channel.companyId);
  }
}

/** `busy`: another run is answering one of its messages at this moment, and writes down how it ends. Leave the row alone. */
export async function processDelivery(db: DB, d: Delivery): Promise<{ note: string; processed: boolean; busy?: boolean }> {
  const kept = d.again?.kept === true;
  const late = !!d.again && Date.now() - d.again.at.getTime() > ANSWER_WITHIN_MS;
  let busy = false;
  let handled = 0;
  let duplicates = 0;
  let albums = 0;
  const refused: string[] = [];
  const checks = new Set<CheckReason>();
  let slipError: unknown = null;
  /**
   * False: the picture could not be put into Payments, and is tried again with this delivery, once its other
   * messages are through. A kept one must not hold up those behind it: a person is told instead.
   */
  const slipRead = async (slip: Promise<void>): Promise<boolean> => {
    try {
      await slip;
    } catch (e) {
      if (!kept) {
        slipError ??= e;
        return false;
      }
      checks.add("slip-not-read");
    }
    return true;
  };
  const allIds = d.entries.flatMap((e) => (e.changes ?? []).flatMap((c) => (c.value?.messages ?? []).map((m) => m.id))).filter(Boolean);
  for (const entry of d.entries) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value) continue;

      // Delivery/read statuses -> update our message row, forward only.
      for (const s of value.statuses ?? []) await applyDeliveryStatus(db, s);

      const receivingId = value.metadata?.phone_number_id ?? null;
      const channel = pickInboundChannel(d.routing, receivingId);
      if (!channel) {
        // A number nobody has assigned to a company. Filing it under a guessed
        // company is how one company's customers end up in another's inbox, so
        // it is refused — the raw delivery is already in webhook_event, and
        // the number shows as "not assigned" on Settings → Phone numbers.
        if (value.messages?.length) refused.push(receivingId ?? "no-number");
        continue;
      }

      const nameById = new Map(
        (value.contacts ?? [])
          .map((c) => [c.wa_id ?? c.user_id, c.profile?.name ?? c.profile?.username] as const)
          .filter(([id]) => !!id) as [string, string | undefined][]
      );
      for (const m of value.messages ?? []) {
        // `from` is a phone number; `from_user_id` is a WhatsApp username id and
        // is ALL we get for a username sender. Reading m.from blindly threw here
        // and took the whole delivery down — Meta then retried it four times.
        const senderId = m.from ?? m.from_user_id;
        if (!senderId) continue;
        // Only says that photos follow; each of them is a message of its own.
        if (isAlbumNotice(m)) {
          albums++;
          continue;
        }
        const step = d.again?.marks[m.id];
        if (step === "done") {
          handled++;
          continue;
        }
        const p = readMessage(m);
        if (step === "flows") {
          checks.add("maybe-answered");
          const was = await savedMessage(db, m.id);
          if (was) {
            await giveOwner(db, was, channel.companyId);
            await slipRead((await keepFile(db, was, p, channel.companyId, true)).slip);
          }
          continue;
        }
        let s: Saved | null = null;
        if (step === "answered") {
          s = await savedMessage(db, m.id);
          if (s && !(await slipRead((await keepFile(db, s, p, channel.companyId, true)).slip))) continue;
          await mark(db, d.eventId, m.id, "done");
          handled++;
          continue;
        }
        if (step === "saved") s = await savedMessage(db, m.id);
        else {
          // Meta REDELIVERS a message whenever it does not get a 2xx fast enough
          // (seen live 2026-10-06: one Confirm / Amend tap arrived three times,
          // 24 s apart, and each copy advanced the flow again — the customer got
          // the reason prompt twice and the run jumped a branch). The id is the
          // same on every copy, so a message already on file is acknowledged and
          // skipped; the first copy's processing, not this one, owns the reply.
          // This look finds the rows saved before the row id was made from that id;
          // recordInboundOnce stops two copies that arrive in the same moment.
          const seen = m.id
            ? await db.query.message.findFirst({ columns: { id: true }, where: and(eq(messageTable.waMessageId, m.id), bypassReadCache()) })
            : undefined;
          if (!seen) s = await saveMessage(db, d, m, p, channel, nameById.get(senderId) ?? null, handled + duplicates);
          // Saved before marks were kept, by this delivery and no other: how far it got is not known.
          // A kept one always had a mark ("begun", until this was written); without it, another copy saved the message.
          else if (d.again && d.eventId && (kept ? !!step : !(await ownedByAnother(db, d.eventId, m.id, d.again.at)))) {
            checks.add("maybe-answered");
            continue;
          }
        }
        if (!s) {
          duplicates++;
          continue;
        }
        const { slip } = await keepFile(db, s, p, channel.companyId, !!d.again);
        // A kept one comes here late by design, in order; only one that broke off in between is looked at again.
        if (d.again && ((!kept && late) || ((!kept || step === "saved") && !(await stillCurrent(db, s, d.again.at, allIds))))) {
          await slipRead(slip);
          checks.add("not-answered");
          await giveOwner(db, s, channel.companyId);
          continue;
        }
        if (m.id && !(await takeFlows(db, d.eventId, m.id))) {
          busy = true;
          continue;
        }
        await answerMessage(db, s, m, p, channel, late);
        if (m.id && p.isMedia) await mark(db, d.eventId, m.id, "answered");
        if (!(await slipRead(slip))) continue;
        if (m.id) await mark(db, d.eventId, m.id, "done");
        handled++;
      }
    }
  }
  const dup = duplicates ? `;duplicate:${duplicates}` : "";
  const later = d.again && !kept ? ";picked-up" : "";
  const answered = `handled:${handled}-message(s)${dup}${later}`;
  if (slipError) throw slipError;
  if (busy) return { note: "", processed: false, busy };
  const check = (["maybe-answered", "not-answered", "slip-not-read"] as const).find((c) => checks.has(c));
  if (check) return { note: `check:${check}`, processed: false };
  if (refused.length) {
    return { note: `dropped:number-not-assigned:${[...new Set(refused)].join(",")}${handled ? `;handled:${handled}-message(s)` : ""}${dup}`, processed: false };
  }
  if (handled > 0) return { note: answered, processed: true };
  if (duplicates) return { note: `handled:duplicate-only${dup}`, processed: true };
  return { note: albums ? "handled:album-notice" : "handled:status-only", processed: true };
}
