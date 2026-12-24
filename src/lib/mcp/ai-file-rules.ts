// One file the person gave the AI, on its way to an action that sends or saves
// it (25 Dec 2026). Pure: the type, content and size checks, and the words the
// card uses. The store is ai-files.ts.
//
// Every file staff sent customers in the 90 days before this (with a recorded
// type) was a JPEG, a PNG or a PDF, so those are what the connector takes.

export const AI_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const AI_FILE_MIMES = ["image/jpeg", "image/png", "application/pdf"] as const;
export type AiFileMime = (typeof AI_FILE_MIMES)[number];
export const AI_FILE_ID = /^aif_[a-f0-9]{32}$/;

export type AiFileMeta = { id: string; name: string; mime: string; size: number };

/** What the bytes really are, by their signature; null = none of the types taken. */
export function sniffMime(b: Uint8Array): AiFileMime | null {
  const at = (sig: number[]) => b.length > sig.length && sig.every((x, i) => b[i] === x);
  if (at([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (at([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (at([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  return null;
}

const EXT: Record<AiFileMime, RegExp> = { "image/jpeg": /\.jpe?g$/i, "image/png": /\.png$/i, "application/pdf": /\.pdf$/i };
const DEFAULT_EXT: Record<AiFileMime, string> = { "image/jpeg": ".jpg", "image/png": ".png", "application/pdf": ".pdf" };

/** The file name as it is stored: one line, no path, ending in the real type's extension. */
export function cleanFileName(raw: unknown, mime: AiFileMime): string {
  const base = String(raw ?? "").split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069"<>|:*?]/g, "").trim().slice(0, 100) || "file";
  return EXT[mime].test(base) ? base : `${base}${DEFAULT_EXT[mime]}`;
}

export type FileCheck = { ok: true; name: string; mime: AiFileMime; base64: string; size: number; bytes: Uint8Array<ArrayBuffer> } | { ok: false; error: string; status: number };

/** The tool's arguments → a checked file, or why it is refused. */
export function checkAiFile(args: { file_name?: unknown; mime?: unknown; base64?: unknown }): FileCheck {
  const no = (error: string, status = 400): FileCheck => ({ ok: false, error, status });
  const mime = String(args.mime ?? "").trim().toLowerCase();
  if (!(AI_FILE_MIMES as readonly string[]).includes(mime)) return no("Only a JPEG or PNG picture, or a PDF, can be attached.");
  if (typeof args.base64 !== "string") return no("Give the file's content as base64.");
  // The length first, so an oversized file is refused before it is decoded.
  if (args.base64.length > Math.ceil(AI_FILE_MAX_BYTES / 3) * 4 + 200) return no(`The file is too large (at most ${AI_FILE_MAX_BYTES / 1024 / 1024} MB).`, 413);
  const b64 = args.base64.replace(/^data:[^,]{0,100},/, "").replace(/\s+/g, "");
  if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return no("The file's content is not valid base64.");
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  if (bytes.length > AI_FILE_MAX_BYTES) return no(`The file is too large (at most ${AI_FILE_MAX_BYTES / 1024 / 1024} MB).`, 413);
  const real = sniffMime(bytes);
  if (real !== mime) return no(`The file's content is not ${mime === "application/pdf" ? "a PDF" : `a ${mime.slice(6).toUpperCase()} picture`}.`);
  return { ok: true, name: cleanFileName(args.file_name, real), mime: real, base64: b64, size: bytes.length, bytes };
}

const TYPE_WORDS: Record<string, string> = { "image/jpeg": "JPEG picture", "image/png": "PNG picture", "application/pdf": "PDF" };
const sizeWords = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** The file on a card: its real name, type and size, never what the AI says it is. */
export const describeFile = (f: AiFileMeta): string => `${f.name} (${TYPE_WORDS[f.mime] ?? f.mime}, ${sizeWords(f.size)})`;

/**
 * Why these bytes are not a finished profile photo, or null. Houzs Connect's own
 * page redraws a photo before it uploads it, which drops the camera's hidden data
 * (where it was taken, which way up). A connector photo skips that page, so one
 * that still carries such data, or is not a small square, is refused: what the
 * person approves is then exactly what colleagues are served.
 */
export function photoProblem(b: Uint8Array, edge = 1024): string | null {
  const redo = "Crop it square, at most 1024 x 1024, save it as a plain JPEG without camera data, and attach it again.";
  let i = 2;
  let size: { w: number; h: number } | null = null;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const m = b[i + 1];
    if (m === 0xda) break; // the picture itself starts
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2 || i + 2 + len > b.length) return `That JPEG is damaged. ${redo}`;
    // APP1 (EXIF, XMP) and APP13 (IPTC) hold the camera's and the editor's notes.
    if (m === 0xe1 || m === 0xed) return `That photo still carries hidden camera data (it can hold where it was taken). ${redo}`;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc && len >= 8) size = { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    i += 2 + len;
  }
  if (!size || !size.w || !size.h || b[i + 1] !== 0xda || b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return `That JPEG is damaged. ${redo}`;
  if (size.w !== size.h || size.w > edge) return `That photo is ${size.w} x ${size.h}. ${redo}`;
  return null;
}

/** Where a catalogue action's file goes, and what that place takes. */
export type FileRule = { use: "customer" | "internal" | "photo"; caption?: { key: string; max: number } };

/** Why this file cannot go there, or null. Asked before the card is shown. */
export function fileRefusal(rule: FileRule, f: AiFileMeta, changes: Record<string, unknown>, photoMax: number, bytes?: Uint8Array): string | null {
  if (rule.use === "photo") {
    if (f.mime !== "image/jpeg") return "A profile photo must be a JPEG.";
    if (f.size > photoMax) return `A profile photo can be at most ${Math.round(photoMax / 1024)} KB. Crop it square and shrink it (256 x 256 is what Houzs Connect shows).`;
    if (!bytes) return "The photo could not be checked. Attach it again.";
    return photoProblem(bytes);
  }
  // The app cuts a longer text silently; the card would then promise more than is sent.
  if (rule.caption) {
    const t = String(changes[rule.caption.key] ?? "").trim();
    if (t.length > rule.caption.max) return `The text with the file is too long (at most ${rule.caption.max} characters).`;
  }
  return null;
}
