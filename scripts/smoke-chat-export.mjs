// Pure smoke (no DB) for HC-0303, the conversation menu's Export chat: the .txt
// says each message's date and time to the second (Malaysia time), who wrote it
// and what, as WhatsApp's own export does; the .html escapes what customers
// typed; and the zip is one a standard unzip opens with the right CRCs.
// Writes the zip to argv[2] when given, so it can be opened by hand.

import { writeFileSync } from "node:fs";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const load = async (p) => {
  const m = await import(p);
  return Object.keys(m).length === 1 && m.default ? m.default : m;
};
const X = await load("../src/lib/chat-export.ts");
const Z = await load("../src/lib/zip.ts");

// 11:28:05 UTC = 19:28:05 in Kuala Lumpur.
const at = new Date("2026-12-19T11:28:05Z");
assert(X.exportStamp(at) === "19/12/2026, 19:28:05", "stamp: dd/mm/yyyy, HH:mm:ss in Malaysia time");
assert(X.exportStamp(new Date("2026-12-19T16:30:00Z")) === "20/12/2026, 00:30:00", "after 4pm UTC it is already the next day here");

assert(X.exportBaseName("Syu (HZ)") === "WhatsApp Chat with Syu (HZ)", "base name as WhatsApp names it");
assert(X.exportBaseName('a/b:c*?"<>|') === "WhatsApp Chat with a_b_c______", "no characters a file name may not have");
assert(X.messageText({ type: "IMAGE", body: "[attachment]\nsee the crack" }, true) === "see the crack", "a photo's caption, not its placeholder");
assert(X.messageText({ type: "TEXT", body: "  hi  " }, false) === "hi", "text trimmed");

const messages = [
  { at, sender: "Syu (HZ)", out: false, text: "export chat, but like screenshot layout?" },
  { at: new Date("2026-12-19T11:28:40Z"), sender: "Syu (HZ)", out: false, text: "because need to have proof\ndate, time and who is texting" },
  { at: new Date("2026-12-19T11:32:00Z"), sender: "Gan CGuang", out: true, text: "noted <b>", failed: true },
  { at: new Date("2026-12-19T11:33:00Z"), sender: "Syu (HZ)", out: false, text: "the crack", media: { kind: "IMAGE", fileName: null, path: null } },
  { at: new Date("2026-12-19T11:34:00Z"), sender: "Syu (HZ)", out: false, text: "", media: { kind: "DOCUMENT", fileName: "do.pdf", path: null } },
  { at: new Date("2026-12-19T11:36:00Z"), sender: "Syu (HZ)", out: false, text: "", fields: { "Delivery date": "24/12/2026" } },
];
const txt = X.chatText(messages);
const lines = txt.split("\r\n");
assert(lines[0] === "19/12/2026, 19:28:05 - Syu (HZ): export chat, but like screenshot layout?", "no header: the first line is the first message");
assert(!txt.includes("#"), "no header lines");
assert(lines.includes("19/12/2026, 19:28:05 - Syu (HZ): export chat, but like screenshot layout?"), "one line: date, time, sender, words");
const i = lines.indexOf("19/12/2026, 19:28:40 - Syu (HZ): because need to have proof");
assert(i > 0 && lines[i + 1] === "date, time and who is texting", "a second line continues under the first");
assert(lines.includes("19/12/2026, 19:32:00 - Gan CGuang: noted <b> (not delivered)"), "a failed send says so; text stays raw");
assert(lines.includes("19/12/2026, 19:33:00 - Syu (HZ): <Media omitted: Photo>") && lines.includes("the crack"), "a photo: left out, then its caption");
assert(lines.includes("19/12/2026, 19:34:00 - Syu (HZ): <Media omitted: Document: do.pdf>"), "a file left out");
assert(lines.includes("19/12/2026, 19:36:00 - Syu (HZ): Delivery date: 24/12/2026"), "a form's fields");

const html = X.chatHtml("Syu (HZ)", messages);
assert(!html.includes("<header") && !html.includes("Exported from"), "html: no header card");
assert(html.includes("noted &lt;b&gt;") && !html.includes("noted <b>"), "html escapes what was typed");
assert(html.includes("Media omitted: Photo") && !html.includes("<img"), "html says a photo was left out");
const pngHtml = X.chatHtml("Syu (HZ)", [
  { at, sender: "Syu", out: false, text: "", media: { kind: "IMAGE", fileName: null, path: "/inbox/c1/media/m1" } },
  { at, sender: "Syu", out: false, text: "", media: { kind: "DOCUMENT", fileName: null, path: "/inbox/c1/media/m2" } },
]);
assert(pngHtml.includes('<img src="/inbox/c1/media/m1"'), "PNG page: the photo comes from the media route");
assert(pngHtml.includes(">Document</a>"), "PNG page: a file with no name says what it is, not our address");
assert(html.includes("19/12/2026 19:28:05"), "html: time to the second under the bubble");
assert(html.includes('class="row out"') && html.includes('class="row in"'), "html: ours right, theirs left");
assert((html.match(/class="day"/g) || []).length === 1, "html: one date line for one day");
assert(html.includes("Not delivered"), "html: a failed send says so");

// The export's own words follow the exporter's 中文 choice; what people wrote is never translated.
const zhTxt = X.chatText([...messages, { at, sender: "Syu (HZ)", out: false, text: "我的沙发什么时候送到？" }], "zh");
const zl = zhTxt.split("\r\n");
assert(zl.includes("19/12/2026, 19:32:00 - Gan CGuang: noted <b> (未送达)"), "zh: not delivered");
assert(zl.includes("19/12/2026, 19:34:00 - Syu (HZ): <未导出媒体：文件: do.pdf>"), "zh: media omitted");
assert(zl.includes("19/12/2026, 19:28:05 - Syu (HZ): 我的沙发什么时候送到？"), "zh: Chinese text kept as typed");
const zhHtml = X.chatHtml("Syu (HZ)", messages, "zh");
assert(zhHtml.includes('<html lang="zh-CN">') && zhHtml.includes("未送达 · ") && !zhHtml.includes("Not delivered"), "zh html: own words in Chinese");
assert(X.chatText(messages).includes("(not delivered)"), "English stays the default");

const enc = new TextEncoder();
assert(Z.crc32(enc.encode("123456789")) === 0xcbf43926, "crc32 check value");
const zip = Z.buildZip([
  { name: "WhatsApp Chat with Syu (HZ).txt", data: enc.encode(txt) },
  { name: "WhatsApp Chat with 小明.html", data: enc.encode(html) },
]);
assert(new DataView(zip.buffer).getUint32(0, true) === 0x04034b50, "zip starts with a local header");
assert(new DataView(zip.buffer).getUint32(zip.length - 22, true) === 0x06054b50, "zip ends with the end record");
if (process.argv[2]) writeFileSync(process.argv[2], zip);

console.log(`smoke-chat-export: ${n} assertions passed`);
