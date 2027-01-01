// What is done with one WhatsApp delivery: save each customer message, keep its file, read a
// payment slip, and let the flows or the automatic reply answer it. The webhook runs it after
// answering Meta; deliveries kept during maintenance come from system-upgrade/put-back.ts.

import { eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { contact as contactTable, message as messageTable } from "@/db/schema";
import { attrs } from "@/lib/format";
import { intakeReceipt, takeInSlip } from "@/lib/receipt-intake";
import { handleInboundMessage } from "@/lib/automation/dispatch";
import { askToType } from "@/lib/automation/ask-to-type";
import { maybeAutoReply } from "@/lib/auto-reply/run";
import { autoAssignConversation } from "@/lib/assignment/auto-assign";
import { pickInboundChannel, type loadRoutingTable } from "./channels";
import { applyDeliveryStatus } from "./delivery-status";
import type { StatusError } from "./failed-status";
import { MEDIA_TYPE, describeNonText, isAlbumNotice } from "./inbound-text";
import { storeInboundMedia } from "./store-inbound-media";
import { getOrCreateConversation, recordInbound } from "./transport";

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

export type WaEntry = { changes?: { value?: WaValue }[] };

/** Automatic words later than this would surprise the customer. */
const AUTOMATIC_WITHIN_MS = 20 * 60_000;

/**
 * The time the chat shows for a kept message: when it arrived, or when the customer wrote it if WhatsApp
 * brought it much later. `place` keeps the messages of one delivery in their order.
 */
function keptAt(arrived: Date, timestamp: string | undefined, place: number): Date {
  const wrote = Number(timestamp) * 1000;
  return new Date((wrote > 0 && arrived.getTime() - wrote > 60_000 ? wrote : arrived.getTime()) + place);
}

/** A delivery that was kept during maintenance, and may be run again after it broke off. */
export interface Kept {
  /** When it arrived. */
  at: Date;
  /** What an earlier run left, by WhatsApp's id of the message. */
  marks: Record<string, string>;
  mark: (messageId: string, step: "begun" | "done") => Promise<void>;
}

export async function processDelivery(
  db: DB,
  entries: WaEntry[],
  routing: Awaited<ReturnType<typeof loadRoutingTable>>,
  held: Kept | null
): Promise<{ note: string; processed: boolean }> {
  const late = held !== null && Date.now() - held.at.getTime() > AUTOMATIC_WITHIN_MS;
  let handled = 0;
  let duplicates = 0;
  let albums = 0;
  const refused: string[] = [];
  /** Kept deliveries only: a message whose handling broke off, a slip that could not be written down. */
  let unsure = false;
  let slipUnread = false;
  for (const entry of entries) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value) continue;

      // Delivery/read statuses -> update our message row, forward only.
      for (const s of value.statuses ?? []) await applyDeliveryStatus(db, s);

      const receivingId = value.metadata?.phone_number_id ?? null;
      const channel = pickInboundChannel(routing, receivingId);
      if (!channel) {
        // A number nobody has assigned to a company. Filing it under a guessed
        // company is how one company's customers end up in another's inbox, so
        // it is refused — the raw delivery is already in webhook_event above, and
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
        // Meta REDELIVERS a message whenever it does not get a 2xx fast enough
        // (seen live 2026-10-06: one Confirm / Amend tap arrived three times,
        // 24 s apart, and each copy advanced the flow again — the customer got
        // the reason prompt twice and the run jumped a branch). The id is the
        // same on every copy, so a message already on file is acknowledged and
        // skipped; the first copy's processing, not this one, owns the reply.
        const step = held && m.id ? held.marks[m.id] : undefined;
        if (step === "done") {
          handled++;
          continue;
        }
        if (m.id) {
          const seen = await db.query.message.findFirst({ where: eq(messageTable.waMessageId, m.id) });
          if (seen) {
            // Saved by an earlier run of this same kept delivery, which broke off: the customer may have been answered.
            if (step === "begun") unsure = true;
            else duplicates++;
            continue;
          }
        }
        if (held && m.id) await held.mark(m.id, "begun");
        // Keep a phone number as digits (that is the key contacts are stored by
        // and the value Cloud API takes back as `to`); keep a user id verbatim,
        // because stripping its non-digits would destroy the identifier.
        const phone = m.from ? m.from.replace(/[^\d]/g, "") : senderId;
        const [contact] = await db
          .insert(contactTable)
          .values({
            companyId: channel.companyId,
            phone,
            name: nameById.get(senderId) ?? null,
            source: "whatsapp",
          })
          .onConflictDoUpdate({
            target: [contactTable.companyId, contactTable.phone],
            set: { phone }, // no-op keep; forces the existing row to be returned
          })
          .returning();
        const convo = await getOrCreateConversation(channel.id, contact.id);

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

        // Flows still get `text` exactly as before: a sticker or a reaction is
        // not an answer to "why do you want to postpone?".
        const inbound = await recordInbound(convo.id, text || describeNonText(m), {
          waMessageId: m.id ?? null,
          type: mediaType ?? (buttonId || flowFields ? "INTERACTIVE" : "TEXT"),
          interactivePayload: flowFields
            ? { kind: "flow_reply", fields: flowFields }
            : buttonId
              ? { tapped: buttonId }
              : m.reaction?.message_id
                ? // Which message it is on: the thread draws it there (whatsapp/reactions.ts).
                  { reactsTo: m.reaction.message_id, emoji: m.reaction.emoji ?? null }
                : mediaPayload ?? (replyTo ? { replyTo } : undefined),
          at: held ? keptAt(held.at, m.timestamp, handled + duplicates) : undefined,
        });

        // Keep our own copy of the customer's media so the thread can still show
        // it after Meta drops the original (~30-day retention). Best-effort: a
        // failure leaves the message with its Meta mediaId, which the serve route
        // still tries — the delivery already succeeded above.
        if (mediaPayload) {
          try {
            const stored = await storeInboundMedia({
              mediaId: mediaPayload.mediaId,
              companyId: channel.companyId,
              conversationId: convo.id,
              messageId: inbound.id,
            });
            if (stored) {
              await db
                .update(messageTable)
                .set({ interactivePayload: { ...mediaPayload, r2Key: stored.r2Key, size: stored.size } })
                .where(eq(messageTable.id, inbound.id));
            }
          } catch (e) {
            console.error("INBOUND_MEDIA_PERSIST_FAIL", e);
          }
        }

        if (isMedia) {
          // An image may be a payment slip — or a poster, a product photo, a
          // chat screenshot. Claude reads it and only a picture showing a paid
          // amount becomes a payment to check (lib/receipt-intake.ts).
          const slip = {
            contactId: contact.id,
            conversationId: convo.id,
            orderRef: (attrs(contact.attributes).ref_1 as string) ?? null,
            mediaId: media?.id ?? null,
            caption: caption ?? null,
          };
          if (!held) await intakeReceipt(slip);
          else
            await takeInSlip(slip).catch((e) => {
              console.error("RECEIPT_INTAKE_FAIL", e);
              slipUnread = true;
            });
        }

        const reaction = m.type === "reaction";
        const flows = await handleInboundMessage(
          contact.id,
          flowFields
            ? { flow: { fields: flowFields } }
            : buttonId
              ? { buttonId, tappedWaId: m.context?.id, inboundMessageId: inbound.id }
              : reaction
                ? { reaction }
                : { text },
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
            contactId: contact.id,
            conversationId: convo.id,
            inboundMessageId: inbound.id,
            type: m.type,
          }).catch((e) => {
            console.error("ASK_TO_TYPE_FAIL", e);
            return false;
          });
          if (!late && !reaction && !askedToType) {
            await maybeAutoReply(db, {
              conversationId: convo.id,
              companyId: channel.companyId,
              inboundMessageId: inbound.id,
            }).catch((e) => console.error("AUTO_REPLY_FAIL", e));
          }
          // This inbound is human-bound — no automation took it — so give the
          // thread an owner if the company has auto-assignment on and nobody owns
          // it yet (the first non-bot inbound). Off by default; never fails the
          // delivery, which is already saved. See lib/assignment/auto-assign.ts.
          if (!convo.assignedAgentId) {
            await autoAssignConversation(db, {
              companyId: channel.companyId,
              conversationId: convo.id,
            }).catch((e) => console.error("AUTO_ASSIGN_FAIL", e));
          }
        }
        if (held && m.id) await held.mark(m.id, "done");
        handled++;
      }
    }
  }
  const dup = duplicates ? `;duplicate:${duplicates}` : "";
  const note = refused.length
    ? `dropped:number-not-assigned:${[...new Set(refused)].join(",")}${handled ? `;handled:${handled}-message(s)` : ""}${dup}`
    : handled > 0
      ? `handled:${handled}-message(s)${dup}`
      : duplicates
        ? `handled:duplicate-only${dup}`
        : albums
          ? "handled:album-notice"
          : "handled:status-only";
  if (unsure) return { note: "check:maybe-answered", processed: false };
  if (slipUnread) return { note: "check:slip-not-read", processed: false };
  return { note, processed: refused.length === 0 };
}
