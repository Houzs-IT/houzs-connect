// The name a chat file is offered back under when someone saves it.
//
// WhatsApp only gives a filename for documents. Photos, videos, voice notes and
// stickers arrive with just a MIME type, so the serve route used to fall back to
// `whatsapp-<messageId>` — no extension. "Save video as…" then wrote a file
// Windows/phones could not open as a video. Here the extension comes from the
// MIME type (or, when that is the generic octet-stream, from the file's first
// bytes), so whatever the customer sent is saved as that same type.
//
// Computed at serve time, so messages received before this change are fixed
// too — nothing stored needs rewriting.

const EXT_BY_MIME: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/3gpp": "3gp",
  "video/3gpp2": "3g2",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
  "video/x-msvideo": "avi",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "audio/wav": "wav",
  "audio/webm": "weba",
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/zip": "zip",
};

/** `audio/ogg; codecs=opus` → `audio/ogg`. */
export function baseMime(mime: string | null | undefined): string {
  return (mime ?? "").split(";")[0].trim().toLowerCase();
}

const GENERIC = new Set(["", "application/octet-stream", "binary/octet-stream"]);

export function isGenericMime(mime: string | null | undefined): boolean {
  return GENERIC.has(baseMime(mime));
}

/**
 * Best guess at a MIME type from a file's first bytes, for files stored or
 * served as octet-stream. Only the formats a WhatsApp customer actually sends.
 */
export function sniffMime(head: Uint8Array): string | null {
  const b = head;
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 12 && ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (brand === "qt  ") return "video/quicktime";
    if (brand.startsWith("3g2")) return "video/3gpp2";
    if (brand.startsWith("3gp")) return "video/3gpp";
    if (brand === "M4A " || brand === "M4B ") return "audio/mp4";
    if (brand === "heic" || brand === "heix" || brand === "mif1") return "image/heic";
    return "video/mp4";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (b.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (b.length >= 6 && ascii(0, 3) === "GIF") return "image/gif";
  if (b.length >= 4 && ascii(0, 4) === "OggS") return "audio/ogg";
  if (b.length >= 5 && ascii(0, 5) === "%PDF-") return "application/pdf";
  if (b.length >= 6 && ascii(0, 6) === "#!AMR\n") return "audio/amr";
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "video/webm";
  if (b.length >= 3 && (ascii(0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0))) return "audio/mpeg";
  return null;
}

export function extensionFor(mime: string | null | undefined): string | null {
  return EXT_BY_MIME[baseMime(mime)] ?? null;
}

/** True when the name already ends in a short extension, e.g. `slip.pdf`. */
function hasExtension(name: string): boolean {
  return /\.[A-Za-z0-9]{1,5}$/.test(name);
}

/**
 * The name to save under: the customer's own filename when WhatsApp gave one
 * (documents), else `whatsapp-<messageId>`; either way given the extension of
 * its type when it has none.
 */
export function mediaFileName(opts: { fileName?: string | null; messageId: string; mime: string | null | undefined }): string {
  const base = opts.fileName?.trim() || `whatsapp-${opts.messageId}`;
  if (hasExtension(base)) return base;
  const ext = extensionFor(opts.mime);
  return ext ? `${base}.${ext}` : base;
}

/**
 * A Content-Disposition value that survives any filename: an ASCII fallback in
 * `filename=` (header values must be bytes, so a Chinese document name would
 * otherwise break the response) and the real name in RFC 5987 `filename*=`.
 */
export function contentDisposition(name: string, type: "inline" | "attachment" = "inline"): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
