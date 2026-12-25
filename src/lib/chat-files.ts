// The bytes behind a chat file (photo, video, voice note, document) and behind a
// payment slip — the ONE loader the inbox media route, the payment receipt route
// and the AI Connector's get_file use, so they all serve the same file the same
// way. Access is NOT decided here: each caller checks the person first (the page
// routes: the conversation's / payment's company; the connector: the inbox
// rail's visibility, stricter).
//
// Chat media: our own R2 copy first (kept at receipt, store-inbound-media.ts —
// it outlives Meta's retention of about a week), else Meta by media id. A payment
// slip is the file of the chat message it came in with.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { downloadMedia, mediaIdOf, mediaInfo } from "@/lib/whatsapp/download";
import { NO_FILE } from "@/lib/plain-answers";

export type R2Like = {
  get: (key: string) => Promise<{ body: ReadableStream; size?: number; httpMetadata?: { contentType?: string } } | null>;
  /** R2's head(): the object's size and type without its body. */
  head?: (key: string) => Promise<{ size?: number; httpMetadata?: { contentType?: string } } | null>;
};

export type LoadedFile =
  | { ok: true; body: ReadableStream | ArrayBuffer; mimeType: string; size: number | null }
  | { ok: false; status: number; error: string };

/** What a message row carries about its file. */
export type MediaPayload = { mediaId?: unknown; fileName?: unknown; r2Key?: unknown; mimeType?: unknown; size?: unknown };

export const mediaPayloadOf = (v: unknown): MediaPayload => (v && typeof v === "object" && !Array.isArray(v) ? (v as MediaPayload) : {});

/** The file name a message's file was sent with, or null. */
export const payloadFileName = (p: MediaPayload): string | null => (typeof p.fileName === "string" && p.fileName ? p.fileName : null);

/** A chat message's file: our R2 copy, else Meta. */
export async function loadMessageMedia(row: { interactivePayload: unknown; mediaUrl: string | null }, bucket: R2Like | null | undefined): Promise<LoadedFile> {
  const payload = mediaPayloadOf(row.interactivePayload);
  // A recorded key whose object is missing falls through to Meta.
  if (typeof payload.r2Key === "string" && payload.r2Key) {
    const obj = bucket ? await bucket.get(payload.r2Key) : null;
    if (obj) {
      const mimeType = obj.httpMetadata?.contentType ?? (typeof payload.mimeType === "string" && payload.mimeType ? payload.mimeType : "application/octet-stream");
      const size = typeof obj.size === "number" ? obj.size : typeof payload.size === "number" ? payload.size : null;
      return { ok: true, body: obj.body, mimeType, size };
    }
  }
  const mediaId = (typeof payload.mediaId === "string" && payload.mediaId) || mediaIdOf(row.mediaUrl);
  if (!mediaId) return { ok: false, status: 404, error: NO_FILE };
  const file = await downloadMedia(mediaId);
  if (!file.ok) return file;
  return { ok: true, body: file.bytes, mimeType: file.mimeType, size: file.bytes.byteLength };
}

/** Which payment's slip: its picture, and the customer who sent it. */
export type SlipOf = { receiptMediaUrl: string | null; contactId: string };

/**
 * The slip as the chat message it came in with. The message knows our own copy;
 * WhatsApp drops the original after about a week, often before the payment is
 * confirmed. With no such message, what the payment itself says.
 */
async function slipMessage(db: Pick<DB, "execute">, slip: SlipOf): Promise<{ interactivePayload: unknown; mediaUrl: string | null }> {
  const mediaId = mediaIdOf(slip.receiptMediaUrl);
  if (!mediaId) return { interactivePayload: null, mediaUrl: null };
  const rows = (await db.execute(sql`
    select m.interactive_payload as payload
    from connect.message m
    join connect.conversation c on c.id = m.conversation_id
    where c.contact_id = ${slip.contactId}
      and m.interactive_payload->>'mediaId' = ${mediaId}
      and m.interactive_payload->>'r2Key' is not null
    limit 1
  `)) as unknown as { payload: unknown }[];
  return { interactivePayload: rows[0]?.payload ?? null, mediaUrl: slip.receiptMediaUrl };
}

/** A payment's slip image: our own copy, else Meta. */
export async function loadReceipt(db: Pick<DB, "execute">, slip: SlipOf, bucket: R2Like | null | undefined): Promise<LoadedFile> {
  return loadMessageMedia(await slipMessage(db, slip), bucket);
}

/** A file's type and size for a file list, without reading its bytes (null = not known). */
export type FileFacts = { mimeType: string | null; size: number | null };

/** A chat message's file facts: the row, then our R2 copy's head, then Meta's media info. */
export async function describeMessageMedia(row: { interactivePayload: unknown; mediaUrl: string | null }, bucket: R2Like | null | undefined): Promise<FileFacts> {
  const p = mediaPayloadOf(row.interactivePayload);
  let mimeType = typeof p.mimeType === "string" && p.mimeType ? p.mimeType : null;
  let size = typeof p.size === "number" ? p.size : null;
  if ((mimeType === null || size === null) && typeof p.r2Key === "string" && p.r2Key && bucket?.head) {
    const h = await bucket.head(p.r2Key).catch(() => null);
    if (h) {
      mimeType ??= h.httpMetadata?.contentType ?? null;
      size ??= typeof h.size === "number" ? h.size : null;
    }
  }
  if (mimeType === null || size === null) {
    const mediaId = (typeof p.mediaId === "string" && p.mediaId) || mediaIdOf(row.mediaUrl);
    if (mediaId) {
      const i = await mediaInfo(mediaId);
      if (i.ok) {
        mimeType ??= i.mimeType;
        size ??= i.size;
      }
    }
  }
  return { mimeType, size };
}

/** A payment slip's file facts: our own copy, else Meta's media info. */
export async function describeReceipt(db: Pick<DB, "execute">, slip: SlipOf, bucket: R2Like | null | undefined): Promise<FileFacts> {
  return describeMessageMedia(await slipMessage(db, slip), bucket);
}
