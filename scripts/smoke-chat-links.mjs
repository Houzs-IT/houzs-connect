// Pure smoke (no DB): a link sent in a conversation is clickable (owner 2026-12-22:
// "当发送链接的时候可以直接detect点开"). Checks the splitter and the rendered anchor.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { splitLinks, Linkified } = await import("../src/components/Linkified.tsx");

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const links = (t) => splitLinks(t).filter((p) => p.kind === "link").map((p) => p.href);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

assert(same(links("no link here"), []), "plain text has no link");
assert(same(links("see https://houzs.my/track?id=1 now"), ["https://houzs.my/track?id=1"]), "https link with a query");
assert(same(links("Pay at http://pay.example.com."), ["http://pay.example.com"]), "a full stop after a link is not part of it");
assert(same(links("(https://maps.app.goo.gl/abc)"), ["https://maps.app.goo.gl/abc"]), "brackets around a link are not part of it");
assert(same(links("https://en.wikipedia.org/wiki/Sofa_(furniture)"), ["https://en.wikipedia.org/wiki/Sofa_(furniture)"]), "a bracket inside the link stays");
assert(same(links("www.houzscentury.com，谢谢"), ["https://www.houzscentury.com"]), "www link gets https and stops at a Chinese comma");
assert(same(links("a https://a.com\nb https://b.com"), ["https://a.com", "https://b.com"]), "two links on two lines");
assert(same(links("javascript:alert(1)"), []), "javascript: is never a link");
assert(splitLinks("hi https://x.com bye").map((p) => p.text).join("") === "hi https://x.com bye", "no text is lost");

const html = renderToStaticMarkup(React.createElement(Linkified, { text: "Track: https://houzs.my/t/1" }));
assert(html.includes('href="https://houzs.my/t/1"'), "renders an anchor with the link");
assert(html.includes('target="_blank"') && html.includes('rel="noopener noreferrer"'), "opens in a new tab safely");
assert(html.startsWith("Track: "), "text before the link is kept");

console.log(`smoke-chat-links: ${n} assertions passed`);
