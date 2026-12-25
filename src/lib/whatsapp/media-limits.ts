/**
 * Meta's media rules for the WhatsApp Cloud API, in ONE place.
 *
 * Both the composer (browser) and the upload server action import this, so this
 * module must stay free of any server-only import — no env, no db, no drizzle.
 * Checking here is the whole point: a file Meta will not take comes back from
 * Graph as "(#100) Invalid parameter", which tells the operator nothing about
 * what they did wrong. The same check runs again on the server, because the
 * browser one is a courtesy and anyone can POST the action directly.
 *
 * Docs: https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media
 */

import { FRAME_ANCESTORS } from "../frame-ancestors";

import { inlineOk } from "../internal-media";

export type AttachmentKind = "IMAGE" | "DOCUMENT";

/** The only image types the Cloud API media endpoint accepts. */
export const IMAGE_MIME_TYPES = ["image/jpeg", "image/png"] as const;

/** The document types Meta lists. Note CSV is NOT on it — .csv is rejected. */
export const DOCUMENT_MIME_TYPES = [
  "application/pdf",
  "text/plain",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
] as const;

/** Meta's hard cap for images. Nothing we can do about this one. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Meta's hard cap for documents — what the Cloud API itself would accept. */
export const META_MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;

/**
 * What THIS deployment accepts for a document, which is far below Meta's 100 MB.
 *
 * The upload runs inside a Cloudflare Worker: the file arrives as a server-action
 * body, is materialised in the isolate, and is then re-sent as a multipart body
 * to Graph — so peak memory is a small multiple of the file size against a 128 MB
 * per-isolate limit, and the whole thing is bounded again by Next's server-action
 * body limit (see `experimental.serverActions.bodySizeLimit` in next.config.ts).
 * 16 MB sits comfortably inside both. Raising this without moving the upload off
 * the Worker (direct-to-Graph from the browser, or R2) will fail at runtime, not
 * in review.
 */
export const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;

/** `accept` for the file input — the same list, in the browser's format. */
export const ATTACHMENT_ACCEPT = [...IMAGE_MIME_TYPES, ...DOCUMENT_MIME_TYPES].join(",");

/**
 * Extension → mime, for the case the browser hands us "" or a generic
 * octet-stream (it happens on Windows for .docx/.xlsx when no app is
 * registered). Meta REQUIRES a concrete `type` on the upload, so guessing from
 * the extension is better than sending octet-stream and being refused.
 */
const EXTENSION_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  pdf: "application/pdf",
  txt: "text/plain",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** The mime we will actually declare to Meta for this file. */
export function resolveMimeType(fileName: string, reportedType: string): string {
  const reported = reportedType.trim().toLowerCase().split(";")[0];
  if (reported && reported !== "application/octet-stream") return reported;
  const ext = fileName.includes(".") ? fileName.split(".").pop()!.toLowerCase() : "";
  return EXTENSION_MIME[ext] ?? reported;
}

export function classifyAttachment(mimeType: string): AttachmentKind | null {
  if ((IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) return "IMAGE";
  if ((DOCUMENT_MIME_TYPES as readonly string[]).includes(mimeType)) return "DOCUMENT";
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export type AttachmentCheck =
  | { ok: true; kind: AttachmentKind; mimeType: string }
  | { ok: false; error: string };

/**
 * Is this file sendable? Returns the resolved kind + mime on success, and a
 * sentence an operator can act on when not.
 */
export function checkAttachment(file: {
  name: string;
  type: string;
  size: number;
}): AttachmentCheck {
  const name = file.name || "This file";
  if (!file.size) return { ok: false, error: `“${name}” is empty.` };

  const mimeType = resolveMimeType(file.name, file.type);
  const kind = classifyAttachment(mimeType);
  if (!kind) {
    return {
      ok: false,
      error:
        `WhatsApp will not accept “${name}”. Images have to be JPEG or PNG; ` +
        `documents have to be PDF, Word, Excel, PowerPoint or plain text.`,
    };
  }

  if (kind === "IMAGE" && file.size > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      error: `“${name}” is ${formatBytes(file.size)}. WhatsApp caps images at ${formatBytes(
        MAX_IMAGE_BYTES
      )} — resize it and try again.`,
    };
  }

  if (kind === "DOCUMENT" && file.size > MAX_DOCUMENT_BYTES) {
    return {
      ok: false,
      error: `“${name}” is ${formatBytes(file.size)}. This inbox sends documents up to ${formatBytes(
        MAX_DOCUMENT_BYTES
      )} — Meta's own limit is ${formatBytes(
        META_MAX_DOCUMENT_BYTES
      )}, but the upload runs through a Cloudflare Worker that cannot hold a file that large.`,
    };
  }

  return { ok: true, kind, mimeType };
}

/**
 * A filename Meta and the multipart encoder will both tolerate: no path
 * separators, no control characters, not absurdly long. Filtered by code point
 * rather than by regex so no control character is ever written into this file.
 */
export function safeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? raw;
  const cleaned = Array.from(base)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 32 && code !== 127;
    })
    .join("")
    .trim();
  return (cleaned || "attachment").slice(0, 200);
}

/**
 * Excel and Word put a picture of the copied cells or text on the clipboard
 * next to the text itself. Such a paste is text, not a photo. An image copied
 * from a web page has HTML but no plain text; a file copied in Finder has its
 * name as plain text but no HTML. Both of those are files.
 */
export function isPastedText(data: { getData(type: string): string }): boolean {
  return !!data.getData("text/html") && !!data.getData("text/plain").trim();
}

/** Meta caps media captions at 1024 characters. */
export const MAX_CAPTION_CHARS = 1024;

/** Mime → extension for chat media saved without one. The reverse of EXTENSION_MIME, plus the
 *  video and audio types WhatsApp sends. */
const MIME_EXTENSION: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "video/quicktime": "mov",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "application/pdf": "pdf",
};

/**
 * The name a chat file is saved under. WhatsApp only names documents, so a
 * video arrives nameless; without an extension Windows saves it as a plain
 * "File" that no player opens (HC-0283). Adds the type's extension unless the
 * name already ends in it.
 */
export function mediaFileName(fileName: string | null | undefined, fallback: string, mimeType: string): string {
  const name = (fileName || fallback).replace(/\.+$/, "");
  const mime = mimeType.split(";")[0].trim().toLowerCase();
  const ext = MIME_EXTENSION[mime];
  if (!ext) return name;
  const own = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return own === ext || EXTENSION_MIME[own] === mime ? name : `${name}.${ext}`;
}

/** Content-Disposition for a file name in any language: an ASCII fallback, plus the
 *  RFC 5987 UTF-8 name. A raw non-ASCII name makes the Response constructor throw. */
export function contentDisposition(type: "inline" | "attachment", name: string): string {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

const SANDBOX_CSP = `sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'; ${FRAME_ANCESTORS}`;

/** A stored file opened on its own never runs as a page of this app. A PDF shown
 *  inline is left out: the browser's PDF viewer does not work in a sandbox. */
export function sandboxHeaders(mimeType: string, inline = true): Record<string, string> {
  return inline && mimeType.split(";")[0].trim().toLowerCase() === "application/pdf" ? { "content-security-policy": FRAME_ANCESTORS } : { "content-security-policy": SANDBOX_CSP };
}

/** Headers for a chat file served from our own origin. The type is the customer's
 *  claim, so only raster images, PDFs, audio and video show inline; anything else
 *  (HTML, SVG, XML...) downloads as bytes, and nosniff stops the browser guessing. */
export function mediaHeaders(mimeType: string, name: string, download = false): Record<string, string> {
  const mime = mimeType.split(";")[0].trim().toLowerCase();
  const inline = !download && (inlineOk(mime) || /^(audio|video)\/[\w.+-]+$/.test(mime));
  return {
    "content-type": inline ? mimeType : "application/octet-stream",
    "content-disposition": contentDisposition(inline ? "inline" : "attachment", name),
    "x-content-type-options": "nosniff",
    ...sandboxHeaders(mime, inline),
    // Private: chat media is customer data. An hour saves a round trip while scrolling.
    "cache-control": "private, max-age=3600",
  };
}
