"use server";

/**
 * Composer actions that talk to Meta directly: attachments and contact cards.
 *
 * Deliberately NOT in src/app/actions.ts — that file is the app-wide action
 * surface and these are the inbox composer's own.
 *
 * Every export here is an async function. A "use server" module may only export
 * async functions, so the size/type constants and result types live in
 * @/lib/whatsapp/media-limits (which the browser imports too) rather than here.
 */

import { revalidatePath } from "next/cache";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, asc, eq, ilike, or } from "drizzle-orm";
import { getCurrentMember } from "@/lib/current-member";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import { myModules } from "@/lib/full-access";
import { NO_INBOX } from "@/lib/inbox-guard";
import { pickerTerm } from "@/lib/contact-picker";
import { mayMessageContact, messagingScope, NOT_MINE, notMine, numberNotMine, type NotMine } from "@/lib/contact-access";
import { can } from "@/lib/permissions";
import { getDb } from "@/db/client";
import { contact, conversation, message } from "@/db/schema";
import { isLive } from "@/lib/whatsapp/cloud-api";
import {
  checkAttachment,
  MAX_CAPTION_CHARS,
  resolveMimeType,
  safeFileName,
} from "@/lib/whatsapp/media-limits";
import {
  buildContactCard,
  mediaConfig,
  sendVoiceNoteMessage,
  uploadMedia,
} from "@/lib/whatsapp/media";
import { checkVoiceNote, formatDuration, voiceFormatOf } from "@/lib/whatsapp/voice";
import { sendOutboundContacts, sendOutboundMedia } from "@/lib/whatsapp/transport";
import { senderForChannel, UNASSIGNED_SENDER } from "@/lib/whatsapp/channels";
import { isReviewChannel } from "@/lib/store-review";
import { demoNotice, reviewer } from "@/lib/review-writes";
import { storeDemoMedia } from "@/lib/whatsapp/store-review-media";

/**
 * A signed-in member, and the conversation must be in THEIR company.
 *
 * The same guard as src/app/actions.ts and inbox/actions.ts, and it is not
 * optional here: everything exported from a "use server" module is a POST
 * endpoint reachable by anyone who can find the action id, and what these
 * actions do is SEND A WHATSAPP MESSAGE. Without the company check any
 * signed-in user could push a file into another tenant's customer thread.
 */
async function authorizeConversation(conversationId: string) {
  if (!conversationId) return { error: NOT_YOURS } as const;
  const me = await getCurrentMember();
  if (!me) return { error: NOT_YOURS } as const;
  if (!(await myModules()).includes("inbox")) return { error: NO_INBOX } as const;
  const db = getDb();
  // Every action here SENDS to the customer: the company rule, the rail's
  // visibility and "Reply to customers" (lib/inbox-guard.ts).
  const r = await authorizeInboxWrite(db, me, conversationId, "reply");
  if (!r.ok) return { error: r.error } as const;
  return { me, db, convo: r.convo, error: null };
}

const NOT_YOURS =
  "You are not signed in, or this conversation does not belong to your company.";

/**
 * Upload a file to Meta and send it on the conversation.
 *
 * Two hops, both to Graph:
 *   1. POST {phone-number-id}/media  (multipart: messaging_product, type, file)
 *      → media id
 *   2. POST {phone-number-id}/messages with { type: "image" | "document", … }
 *      referencing that id
 *
 * The message row is written by sendOutboundMedia() in the transport, which
 * stamps the returned wa id or flips the row to FAILED — the same pattern the
 * text and template sends already use.
 */
export async function sendAttachment(
  formData: FormData
): Promise<{ ok: boolean; error?: string }> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const caption = String(formData.get("caption") ?? "")
    .trim()
    .slice(0, MAX_CAPTION_CHARS);
  // Blob, not File: File extends Blob and every runtime this ships to gives us
  // one, but a Blob-only entry would still be perfectly sendable, and reading
  // the name off it by hand avoids depending on a global that may not exist.
  const file = formData.get("file");
  if (!(file instanceof Blob)) return { ok: false, error: "No file was attached." };
  const originalName = typeof (file as File).name === "string" ? (file as File).name : "attachment";

  const auth = await authorizeConversation(conversationId);
  if (auth.error !== null) return { ok: false, error: auth.error };

  // Re-run the browser's check server-side: it is the only one that counts.
  const mimeType = resolveMimeType(originalName, file.type);
  const check = checkAttachment({ name: originalName, type: mimeType, size: file.size });
  if (!check.ok) return { ok: false, error: check.error };

  // The store review demo company keeps the file itself; nothing goes to Meta.
  if (await isReviewChannel(auth.db, auth.convo.channelId)) {
    if (await reviewer()) await demoNotice();
    const name = safeFileName(originalName);
    const kept = await storeDemoMedia(auth.db, getCloudflareContext().env.FILES, {
      companyId: auth.me.companyId,
      conversationId,
      memberId: auth.me.id,
      file,
      type: check.kind,
      body: `${caption ? `${caption}\n` : ""}[${check.kind === "IMAGE" ? "image" : "document"}] ${name}`,
      mimeType: check.mimeType,
      fileName: name,
    });
    revalidatePath(`/inbox/${conversationId}`);
    revalidatePath("/inbox");
    return kept;
  }

  // Upload under the number this conversation lives on: a media id belongs to
  // the number it was uploaded under, and the send below uses that same number.
  const from = await senderForChannel(auth.db, auth.convo.channelId);
  if (isLive() && !from) return { ok: false, error: UNASSIGNED_SENDER };
  const cfg = mediaConfig(from);
  if (!cfg || !isLive()) {
    // Nothing to fall back to: an attachment only exists once Meta has the
    // bytes, so there is no honest row to record in DEMO. Say so rather than
    // writing a message the customer will never receive.
    return {
      ok: false,
      error:
        "WhatsApp is not connected (DEMO mode), so there is nowhere to upload the file. " +
        "Files cannot be sent here: WhatsApp is not switched on for this system. Ask IT.",
    };
  }

  const fileName = safeFileName(originalName);
  const uploaded = await uploadMedia(cfg, file, fileName, check.mimeType);
  if (!uploaded.ok) return { ok: false, error: uploaded.error };

  const sent = await sendOutboundMedia(conversationId, {
    kind: check.kind,
    mediaId: uploaded.data.id,
    mimeType: check.mimeType,
    fileName,
    caption,
    sentByMemberId: auth.me.id,
  });

  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
  return sent;
}

/**
 * Upload a recorded voice note and send it on the conversation.
 *
 * The two Graph hops are exactly the attachment path's and are the same code:
 * uploadMedia() puts the bytes at {phone-number-id}/media, then
 * sendVoiceNoteMessage() sends { type: "audio", audio: { id } } — no caption
 * and no filename, because an audio message carries neither.
 *
 * The message row is written here rather than through sendOutboundMedia() in
 * the transport, and that is a deliberate, narrow exception. OutboundMedia.kind
 * is IMAGE | DOCUMENT, and its mediaBody() turns anything that is not an image
 * into "[document] …" — so routing a voice note through it would file every one
 * of them in the inbox as a document. The thread would then describe a message
 * the customer never received, which is the exact failure mode this codebase
 * keeps paying for. The insert below therefore mirrors sendOutboundMedia()
 * step for step (blocked gate first, row before the send, waMessageId or FAILED
 * stamped after) and any change there belongs here too.
 */
export async function sendVoiceNote(
  formData: FormData
): Promise<{ ok: boolean; error?: string }> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const clip = formData.get("audio");
  if (!(clip instanceof Blob)) return { ok: false, error: "No recording was attached." };
  const rawDuration = Number(formData.get("durationMs") ?? 0);
  const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : 0;

  const auth = await authorizeConversation(conversationId);
  if (auth.error !== null) return { ok: false, error: auth.error };

  // The same gate every other send passes: a blocked contact must leave no
  // trace of a message that was never meant to exist.
  if (auth.convo.contact.blocked) {
    const who = auth.convo.contact.name ?? auth.convo.contact.phone;
    return { ok: false, error: `${who} is blocked — unblock them on the Contacts page to message them.` };
  }

  // Re-run the browser's check here: that one is a courtesy, this one counts.
  const check = checkVoiceNote({ type: clip.type, size: clip.size });
  if (!check.ok) return { ok: false, error: check.error };
  // Ogg from some browsers, MP4 from an iPhone: what arrived decides both.
  const { uploadMime, fileName } = voiceFormatOf(clip.type)!;

  // The store review demo company keeps the recording itself; nothing goes to Meta.
  if (await isReviewChannel(auth.db, auth.convo.channelId)) {
    if (await reviewer()) await demoNotice();
    const kept = await storeDemoMedia(auth.db, getCloudflareContext().env.FILES, {
      companyId: auth.me.companyId,
      conversationId,
      memberId: auth.me.id,
      file: clip,
      type: "AUDIO",
      body: durationMs > 0 ? `[voice note] ${formatDuration(durationMs)}` : "[voice note]",
      mimeType: uploadMime,
      fileName,
      durationMs,
    });
    revalidatePath(`/inbox/${conversationId}`);
    revalidatePath("/inbox");
    return kept;
  }

  const from = await senderForChannel(auth.db, auth.convo.channelId);
  if (isLive() && !from) return { ok: false, error: UNASSIGNED_SENDER };
  const cfg = mediaConfig(from);
  if (!cfg || !isLive()) {
    // Same as an attachment: the recording only exists once Meta holds the
    // bytes, so there is no honest row to write in DEMO.
    return {
      ok: false,
      error:
        "WhatsApp is not connected (DEMO mode), so there is nowhere to upload the recording. " +
        "Voice notes cannot be sent here: WhatsApp is not switched on for this system. Ask IT.",
    };
  }

  const uploaded = await uploadMedia(cfg, clip, fileName, uploadMime);
  if (!uploaded.ok) return { ok: false, error: uploaded.error };
  const mediaId = uploaded.data.id;

  const [row] = await auth.db
    .insert(message)
    .values({
      conversationId,
      direction: "OUT",
      type: "AUDIO",
      body: durationMs > 0 ? `[voice note] ${formatDuration(durationMs)}` : "[voice note]",
      // Meta hosts the audio for 30 days; this app has no blob store. Same
      // convention the inbound webhook uses for customer media.
      mediaUrl: `whatsapp-media:${mediaId}`,
      isBot: false,
      sentByMemberId: auth.me.id,
      status: "SENT",
      interactivePayload: {
        kind: "media",
        mediaId,
        mimeType: uploadMime,
        fileName,
        ...(durationMs > 0 ? { durationMs } : {}),
      },
    })
    .returning();

  await auth.db
    .update(conversation)
    .set({ lastMessageAt: new Date(), unreadCount: 0 })
    .where(eq(conversation.id, conversationId));

  const sent = await sendVoiceNoteMessage(cfg, auth.convo.contact.phone, mediaId);
  // A row that reads SENT while the customer got nothing is worse than no row.
  await auth.db
    .update(message)
    .set(sent.ok ? { waMessageId: sent.data } : { status: "FAILED" })
    .where(eq(message.id, row.id));

  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
  return sent.ok ? { ok: true } : { ok: false, error: sent.error };
}

/** How many contacts the composer's picker shows at once. */
const CONTACT_PAGE = 40;

/**
 * The contact pickers ("Send a contact", "New conversation"): only customers
 * the person may message (lib/contact-access.ts messagingScope), never another
 * company's. `notMine` answers a whole phone number of someone else's customer.
 */
export async function listInboxContacts(
  query = ""
): Promise<{ contacts: { id: string; name: string | null; phone: string }[]; notMine: NotMine | null }> {
  const none = { contacts: [], notMine: null };
  const me = await getCurrentMember();
  // Every use of the picker sends something to a customer.
  if (!me || !(await myModules()).includes("inbox") || !(await can(me, "reply"))) return none;
  // Nobody is listed until enough is typed, and no email leaves the server.
  const q = pickerTerm(query);
  if (!q) return none;
  const db = getDb();
  const contacts = await db.query.contact.findMany({
    columns: { id: true, name: true, phone: true },
    where: and(
      eq(contact.companyId, me.companyId),
      or(ilike(contact.name, `%${q}%`), ilike(contact.phone, `%${q}%`)),
      await messagingScope(db, me)
    ),
    orderBy: asc(contact.name),
    limit: CONTACT_PAGE,
  });
  return { contacts, notMine: contacts.length ? null : await numberNotMine(db, me, query) };
}

/**
 * Send one of the company's contacts as a WhatsApp contact card.
 *
 * POST {phone-number-id}/messages with
 *   { type: "contacts", contacts: [{ name: {…}, phones: [{ phone, wa_id }], … }] }
 * which WhatsApp renders as a tappable card the customer can save or message.
 */
export async function sendContactCard(
  formData: FormData
): Promise<{ ok: boolean; error?: string }> {
  const conversationId = String(formData.get("conversationId") ?? "");
  const contactId = String(formData.get("contactId") ?? "");
  if (!contactId) return { ok: false, error: "No contact was chosen." };

  const auth = await authorizeConversation(conversationId);
  if (auth.error !== null) return { ok: false, error: auth.error };

  // The conversation being theirs does not make the CONTACT theirs: the id
  // comes from the browser, so it gets its own company check.
  const row = await auth.db.query.contact.findFirst({
    where: eq(contact.id, contactId),
  });
  if (!row || row.companyId !== auth.me.companyId) {
    return { ok: false, error: "That contact is not in your company." };
  }
  if (!(await mayMessageContact(auth.db, auth.me, row.id))) {
    return { ok: false, error: NOT_MINE[await notMine(auth.db, row.id)] };
  }

  const card = buildContactCard({ name: row.name, phone: row.phone, email: row.email });
  const label = card.name.formatted_name;
  if (await reviewer()) await demoNotice();
  const sent = await sendOutboundContacts(conversationId, [card], {
    body: `[contact] ${label} · ${card.phones?.[0]?.phone ?? row.phone}`,
    sentByMemberId: auth.me.id,
  });

  revalidatePath(`/inbox/${conversationId}`);
  revalidatePath("/inbox");
  return sent;
}
