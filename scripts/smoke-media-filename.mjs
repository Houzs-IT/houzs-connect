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

const { mediaFileName } = await import("../src/lib/whatsapp/media-limits.ts");

eq(mediaFileName(null, "q16o9", "video/mp4"), "whatsapp-q16o9.mp4", "an unnamed video gets .mp4");
eq(mediaFileName(undefined, "abc", "video/3gpp"), "whatsapp-abc.3gp", "an unnamed 3gpp video gets .3gp");
eq(mediaFileName("", "abc", "image/jpeg"), "whatsapp-abc.jpg", "an unnamed photo gets .jpg");
eq(mediaFileName(null, "abc", "audio/ogg; codecs=opus"), "whatsapp-abc.ogg", "a voice note's codec parameter is ignored");
eq(mediaFileName("HC-SO-2611-209.pdf", "abc", "application/pdf"), "HC-SO-2611-209.pdf", "a named PDF keeps its name");
eq(mediaFileName("Quote.XLSX", "abc", "application/octet-stream"), "Quote.XLSX", "a name with an extension is left alone");
eq(mediaFileName("report", "abc", "application/pdf"), "report.pdf", "a named file with no extension gets one");
eq(mediaFileName(null, "abc", "application/octet-stream"), "whatsapp-abc", "an unknown type adds no made-up extension");

console.log("smoke-media-filename: ok");
