// Pure smoke for the name a chat file is saved under (no DB, no network).
//
// The bug this guards: a customer's video was offered back as `whatsapp-<id>`
// with no extension, so "Save video as…" wrote a file that would not open as a
// video. Whatever type was sent must be saved as that same type.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { mediaFileName, contentDisposition, sniffMime, isGenericMime, baseMime } = await import("../src/lib/whatsapp/media-filename.ts");

const id = "m1";
const eq = (a, b, msg) => assert(a === b, `${msg} — got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);

// No filename from WhatsApp (photo / video / voice note): the type's extension.
eq(mediaFileName({ messageId: id, mime: "video/mp4" }), "whatsapp-m1.mp4", "a video saves as .mp4");
eq(mediaFileName({ messageId: id, mime: "video/quicktime" }), "whatsapp-m1.mov", "an iPhone video saves as .mov");
eq(mediaFileName({ messageId: id, mime: "video/3gpp" }), "whatsapp-m1.3gp", "a 3gp video saves as .3gp");
eq(mediaFileName({ messageId: id, mime: "image/jpeg" }), "whatsapp-m1.jpg", "a photo saves as .jpg");
eq(mediaFileName({ messageId: id, mime: "image/webp" }), "whatsapp-m1.webp", "a sticker saves as .webp");
eq(mediaFileName({ messageId: id, mime: "audio/ogg; codecs=opus" }), "whatsapp-m1.ogg", "a voice note (with codec params) saves as .ogg");
eq(mediaFileName({ messageId: id, mime: "application/octet-stream" }), "whatsapp-m1", "an unknown type gets no made-up extension");

// A document keeps the customer's own name; one without an extension gets it.
eq(mediaFileName({ fileName: "slip.pdf", messageId: id, mime: "application/pdf" }), "slip.pdf", "a named document keeps its name");
eq(mediaFileName({ fileName: "Quotation", messageId: id, mime: "application/pdf" }), "Quotation.pdf", "a document named without extension gets one");
eq(mediaFileName({ fileName: "  ", messageId: id, mime: "video/mp4" }), "whatsapp-m1.mp4", "a blank name falls back");

// Sniffing octet-stream bytes.
const bytes = (s, extra = []) => new Uint8Array([...Buffer.from(s, "latin1"), ...extra]);
eq(sniffMime(bytes("\0\0\0\x18ftypisom\0\0\x02\0")), "video/mp4", "an MP4 is sniffed");
eq(sniffMime(bytes("\0\0\0\x14ftypqt  \0\0\x02\0")), "video/quicktime", "a MOV is sniffed");
eq(sniffMime(bytes("\0\0\0\x18ftyp3gp4\0\0\x02\0")), "video/3gpp", "a 3GP is sniffed");
eq(sniffMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg", "a JPEG is sniffed");
eq(sniffMime(bytes("OggS\0\x02")), "audio/ogg", "an Ogg voice note is sniffed");
eq(sniffMime(bytes("%PDF-1.7")), "application/pdf", "a PDF is sniffed");
eq(sniffMime(bytes("hello world")), null, "plain bytes are not guessed");

assert(isGenericMime("application/octet-stream") && isGenericMime(null) && isGenericMime(""), "octet-stream / missing count as generic");
assert(!isGenericMime("video/mp4"), "a real type is not generic");
eq(baseMime("Audio/OGG; codecs=opus"), "audio/ogg", "params and case are dropped");

// Content-Disposition: always bytes-safe, real name in filename*.
eq(contentDisposition("whatsapp-m1.mp4"), `inline; filename="whatsapp-m1.mp4"; filename*=UTF-8''whatsapp-m1.mp4`, "an ASCII name");
const cn = contentDisposition("报价单.pdf");
assert(/^[\x20-\x7e]*$/.test(cn), "a Chinese name still gives an ASCII-only header");
assert(cn.includes(`filename*=UTF-8''%E6%8A%A5%E4%BB%B7%E5%8D%95.pdf`), "the Chinese name survives in filename*");
assert(!contentDisposition('a"b\r\n.pdf').includes('"b'), "quotes and newlines cannot break the header");
new Headers({ "content-disposition": cn }); // throws if not a valid header value

console.log("smoke-media-filename: all assertions passed");
