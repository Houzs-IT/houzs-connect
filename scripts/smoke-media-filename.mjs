// Pure smoke for the name a chat file downloads under (HC-0283).
//
// WhatsApp only names documents. A video, photo or voice note fell back to
// `whatsapp-<id>` with no extension, so Chrome on Windows saved it as a plain
// "File". Pins mediaFileName() in src/lib/whatsapp/media-limits.ts.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`ASSERT FAILED: ${msg} (got ${JSON.stringify(actual)})`);
}

const { mediaFileName, contentDisposition, mediaHeaders } = await import("../src/lib/whatsapp/media-limits.ts");

eq(mediaFileName(null, "whatsapp-q16o9", "video/mp4"), "whatsapp-q16o9.mp4", "an unnamed video gets .mp4");
eq(mediaFileName(undefined, "whatsapp-abc", "video/3gpp"), "whatsapp-abc.3gp", "an unnamed 3gpp video gets .3gp");
eq(mediaFileName("", "whatsapp-abc", "image/jpeg"), "whatsapp-abc.jpg", "an unnamed photo gets .jpg");
eq(mediaFileName(null, "whatsapp-abc", "audio/ogg; codecs=opus"), "whatsapp-abc.ogg", "a voice note's codec parameter is ignored");
eq(mediaFileName("HC-SO-2611-209.pdf", "whatsapp-abc", "application/pdf"), "HC-SO-2611-209.pdf", "a named PDF keeps its name");
eq(mediaFileName("Quote.XLSX", "whatsapp-abc", "application/octet-stream"), "Quote.XLSX", "a name with an extension is left alone");
eq(mediaFileName("report", "whatsapp-abc", "application/pdf"), "report.pdf", "a named file with no extension gets one");
eq(mediaFileName(null, "whatsapp-abc", "application/octet-stream"), "whatsapp-abc", "an unknown type adds no made-up extension");

// Review findings on PR 250: a dotted name is not proof of an extension, and
// more WhatsApp types need one.
eq(mediaFileName("Quote 2026.12", "x", "application/pdf"), "Quote 2026.12.pdf", "a version number is not an extension");
eq(mediaFileName("photo.JPEG", "x", "image/jpeg"), "photo.JPEG", "jpeg counts as the jpg type's own extension");
eq(mediaFileName("clip.", "x", "video/mp4"), "clip.mp4", "a trailing dot is not doubled");
eq(mediaFileName(null, "whatsapp-abc", "video/quicktime"), "whatsapp-abc.mov", "an iPhone video gets .mov");
eq(mediaFileName("Hello", "file-1", "video/mp4"), "Hello.mp4", "a caption-named video (Settings -> Files) gets .mp4");

// Non-ASCII names: a raw Chinese name in the header throws, so the route 500s.
const cd = contentDisposition("inline", "报价单.pdf");
new Headers({ "content-disposition": cd });
eq(cd, "inline; filename=\"___.pdf\"; filename*=UTF-8''%E6%8A%A5%E4%BB%B7%E5%8D%95.pdf", "a Chinese name keeps an ASCII fallback and a UTF-8 name");
eq(contentDisposition("attachment", 'a"b\r\nc'), "attachment; filename=\"a_b__c\"; filename*=UTF-8''a%22b%0D%0Ac", "quotes and line breaks cannot break out of the header");

// A customer's file is served from our own origin with the staff session, so the
// type they claim must never let it run as a page (rnd 2026-12-11 #3).
const img = mediaHeaders("image/jpeg", "a.jpg");
eq(img["content-type"], "image/jpeg", "a photo keeps its type");
eq(img["content-disposition"].startsWith("inline;"), true, "a photo shows inline");
eq(img["x-content-type-options"], "nosniff", "a photo is never sniffed");
eq(mediaHeaders("audio/ogg; codecs=opus", "v.ogg")["content-disposition"].startsWith("inline;"), true, "a voice note plays inline");
eq(mediaHeaders("video/mp4", "c.mp4")["content-type"], "video/mp4", "a video plays inline");
eq(mediaHeaders("application/pdf", "q.pdf")["content-type"], "application/pdf", "a PDF shows inline");
for (const bad of ["text/html", "image/svg+xml", "application/xhtml+xml", "text/xml", "application/javascript", "TEXT/HTML; charset=utf-8"]) {
  const h = mediaHeaders(bad, "x");
  eq(h["content-type"], "application/octet-stream", `${bad} is served as bytes`);
  eq(h["content-disposition"].startsWith("attachment;"), true, `${bad} downloads`);
  eq(h["x-content-type-options"], "nosniff", `${bad} is never sniffed`);
}
eq(mediaHeaders("image/png", "a.png", true)["content-disposition"].startsWith("attachment;"), true, "?download=1 still downloads a photo");

console.log("smoke-media-filename: ok");
