// The bytes behind a chat file (photo, video, voice note, document) and behind a
// payment slip — the ONE loader the inbox media route, the payment receipt route
// and the AI Connector's get_file use, so they all serve the same file the same
// way. Access is NOT decided here: each caller checks the person first (the page
// routes: the conversation's / payment's company; the connector: the inbox
// rail's visibility, stricter).
//
// Chat media: our own R2 copy first (kept at receipt, store-inbound-media.ts —
// it outlives Meta's ~30-day retention), else Meta by media id. Payment slips:
// Meta by media id (receipt-intake.ts stores only the id).

import { downloadMedia, mediaIdOf } from "@/lib/whatsapp/download";

export type R2Like = { get: (key: string) => Promise<{ body: ReadableStream; size?: number; httpMetadata?: { contentType?: string } } | null> };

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
  if (!mediaId) return { ok: false, status: 404, error: "No file" };
  const file = await downloadMedia(mediaId);
  if (!file.ok) return file;
  return { ok: true, body: file.bytes, mimeType: file.mimeType, size: file.bytes.byteLength };
}

/** A payment's slip image, from Meta. */
export async function loadReceipt(receiptMediaUrl: string | null): Promise<LoadedFile> {
  const mediaId = mediaIdOf(receiptMediaUrl);
  if (!mediaId) return { ok: false, status: 404, error: "No image" };
  const file = await downloadMedia(mediaId);
  if (!file.ok) return file;
  return { ok: true, body: file.bytes, mimeType: file.mimeType, size: file.bytes.byteLength };
}
