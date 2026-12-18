// Pure smoke (no DB): a chat picture sits in a fixed frame, so the thread does not
// jump while it loads (audit 2026-12-17: the unsized <img> grew from 0 to up to
// 288 px as it arrived). Renders ChatMedia to HTML and reads the classes.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { ChatMedia } = await import("../src/components/inbox/ChatMedia.tsx");

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const labels = { gone: "gone", open: "Open", download: "Download", noPreview: "none", close: "Close" };
const html = renderToStaticMarkup(
  React.createElement(ChatMedia, { src: "/inbox/c1/media/m1", kind: "IMAGE", fileName: "photo.jpg", labels })
);

const frame = html.match(/<button[^>]*data-chat-image-frame[^>]*>/)?.[0] ?? "";
assert(frame !== "", "the picture is inside the frame button");
const frameClass = frame.match(/class="([^"]*)"/)?.[1].split(/\s+/) ?? [];
assert(frameClass.includes("h-60") && frameClass.includes("w-60"), "the frame has a fixed height and width");
assert(frameClass.includes("overflow-hidden"), "nothing spills out of the frame");

const img = html.match(/<img[^>]*>/)?.[0] ?? "";
const imgClass = img.match(/class="([^"]*)"/)?.[1].split(/\s+/) ?? [];
assert(imgClass.includes("h-full") && imgClass.includes("w-full"), "the picture fills the frame instead of sizing it");
assert(imgClass.includes("object-contain"), "the picture is shown whole, not cropped");
assert(/loading="lazy"/.test(img), "the picture still loads lazily");

const doc = renderToStaticMarkup(
  React.createElement(ChatMedia, { src: "/inbox/c1/media/m2", kind: "DOCUMENT", fileName: "quote.pdf", labels })
);
assert(!doc.includes("data-chat-image-frame"), "a document keeps its file card, not the picture frame");

console.log(`smoke-chat-image-frame: ${n} assertions passed`);
