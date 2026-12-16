// How a customer's file is handed back to the browser (security audit
// 2026-12-15, CN-14). The type of a WhatsApp document is whatever the sender's
// phone declared, so a .html or .svg "document" served inline with that type
// would run as a page of this app. Only types a browser shows without running
// anything are served inline; everything else downloads as octet-stream. Every
// answer carries nosniff and a sandbox CSP, so even a mislabelled file cannot
// script this origin. Pure, pinned by scripts/smoke-security-medlow.mjs.

import { contentDisposition } from "@/lib/whatsapp/media-limits";

const INLINE = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "audio/aac",
  "audio/amr",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/opus",
  "video/mp4",
  "video/3gpp",
]);

const bare = (mime: string) => (mime || "").split(";")[0].trim().toLowerCase();

/** May a file of this declared type be shown inline? Raster images, PDF, audio and video only. */
export function mediaInlineOk(mime: string): boolean {
  return INLINE.has(bare(mime));
}

/** Sandboxed: no script, no form, no plugin, nothing of this origin. A PDF keeps Chrome's viewer working. */
const SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'";

/** The response headers for one customer file. */
export function mediaHeaders(opts: { mime: string; fileName: string; download?: boolean; cacheControl?: string }): Record<string, string> {
  const inline = !opts.download && mediaInlineOk(opts.mime);
  const pdf = bare(opts.mime) === "application/pdf";
  return {
    "content-type": inline ? bare(opts.mime) : "application/octet-stream",
    "content-disposition": contentDisposition(inline ? "inline" : "attachment", opts.fileName),
    "x-content-type-options": "nosniff",
    ...(inline && pdf ? {} : { "content-security-policy": SANDBOX_CSP }),
    "cache-control": opts.cacheControl ?? "private, max-age=3600",
  };
}
