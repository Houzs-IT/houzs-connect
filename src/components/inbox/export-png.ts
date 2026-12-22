// "Export chat → As pictures (PNG)" (HC-0303): the chat's bubble page
// (lib/chat-export.ts chatHtml, from inbox/[id]/export?format=png) drawn as
// PNG pictures in the browser, cut at message boundaries into pages about a
// phone screenshot tall, so a salesperson can send them on WhatsApp as proof.
// Only a message too tall for any one picture is itself cut, between its lines.
// One page: one .png. More: a .zip of numbered pages.
//
// No library and no server browser: the page is laid out off-screen, each
// page's HTML goes into an SVG <foreignObject>, and the SVG is drawn on a
// canvas. That only works when everything in it is inline, so photos are
// fetched (the media route checks the person) and put in as small data URLs.

import { buildZip } from "@/lib/zip";
import { EXPORT_WORDS, xmlSafe } from "@/lib/chat-export";
import type { Lang } from "@/lib/i18n/dict";

const WIDTH = 760;
/** CSS pixels per page: about one tall phone screenshot of chat. */
const PAGE_HEIGHT = 1500;
const SCALE = 2;
/** CSS pixels: a taller message does not fit one picture. A canvas can be 65,535 px high in
 *  Chrome but 32,767 in Firefox, so 16,000 at 2x, with room for the date line. */
const MAX_MESSAGE_HEIGHT = 16_000;
/** What a cut message's piece may hold, leaving room on the page for date, sender and time. */
const PIECE_HEIGHT = PAGE_HEIGHT - 200;
/** Photos drawn per export; past this a photo shows as a "Photo" box. */
const MAX_PHOTOS = 60;
const PHOTO_MAX_PX = 900;

async function photoDataUrl(src: string): Promise<string | null> {
  try {
    const res = await fetch(src, { credentials: "same-origin" });
    if (!res.ok) return null;
    const bmp = await createImageBitmap(await res.blob());
    const k = Math.min(1, PHOTO_MAX_PX / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    const g = c.getContext("2d")!;
    // JPEG has no see-through: without a white floor, a transparent PNG's clear parts turn black.
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    return c.toDataURL("image/jpeg", 0.85);
  } catch {
    return null;
  }
}

function fileBox(doc: Document, text: string): HTMLElement {
  const d = doc.createElement("div");
  d.className = "file gone";
  d.textContent = text;
  return d;
}

/** Wait for every <img> under root to finish (or fail), so heights are final before cutting. */
const imagesReady = (root: ParentNode) =>
  Promise.all(
    [...root.querySelectorAll("img")].map((img) =>
      img.complete ? Promise.resolve() : new Promise<void>((r) => ((img.onload = () => r()), (img.onerror = () => r())))
    )
  );

/** The screen top and bottom of the line that character `i` sits on. A character with no box
 *  of its own (some line breaks) goes with the next one that has. */
function lineAt(text: Text, i: number): DOMRect | null {
  const r = document.createRange();
  for (let j = i; j < text.length; j++) {
    r.setStart(text, j);
    r.setEnd(text, j + 1);
    const box = r.getClientRects()[0];
    if (box) return box;
  }
  return null;
}

/** The first character at or after `from` whose line ends below `limit`: where to cut so that
 *  no line is halved. Lines only go down as the text goes on, so halving the range finds it. */
function cutPoint(text: Text, from: number, limit: number): number {
  let lo = from;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const box = lineAt(text, mid);
    if (box && box.bottom > limit) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * A message taller than a picture can be, as several: each has the bubble, the sender and the
 * time, and the next lines of what was written, cut where the browser had already ended a line.
 * The bubble keeps its width, so every line stays the line it was. `row` must be laid out.
 */
function splitMessage(row: HTMLElement): HTMLElement[] {
  const bubble = row.querySelector<HTMLElement>(".bubble")!;
  const who = bubble.querySelector(":scope > .who")!;
  const time = bubble.querySelector(":scope > .time")!;
  const width = Math.ceil(bubble.getBoundingClientRect().width);

  const pieces: HTMLElement[] = [];
  let body: HTMLElement; // the open piece's bubble
  let form: HTMLElement | null; // its <dl>, once a form answer is in it
  let empty: boolean;
  let limit: number; // where the open piece ends, on the uncut message
  const open = (top: number) => {
    const piece = row.cloneNode(false) as HTMLElement;
    body = bubble.cloneNode(false) as HTMLElement;
    body.style.cssText = `width:${width}px;max-width:none`;
    body.append(who.cloneNode(true), time.cloneNode(true));
    piece.append(body);
    pieces.push(piece);
    form = null;
    empty = true;
    limit = top + PIECE_HEIGHT;
  };
  const put = (el: Node, dl: Element | null) => {
    if (dl && !form) {
      form = dl.cloneNode(false) as HTMLElement;
      body.insertBefore(form, body.lastChild);
    }
    if (dl) form!.append(el);
    else body.insertBefore(el, body.lastChild);
    empty = false;
  };

  const units = [...bubble.children]
    .filter((c) => c !== who && c !== time)
    .flatMap((c): { el: Element; dl: Element | null }[] => (c.tagName === "DL" ? [...c.children].map((el) => ({ el, dl: c })) : [{ el: c, dl: null }]));
  open(units[0].el.getBoundingClientRect().top);
  for (const { el, dl } of units) {
    const box = el.getBoundingClientRect();
    if (box.bottom <= limit!) {
      put(el.cloneNode(true), dl);
      continue;
    }
    el.normalize(); // the HTML parser starts a new text node every 65,536 characters
    const text = el.childNodes.length === 1 && el.firstChild instanceof Text ? el.firstChild : null;
    if (!text) {
      // A photo or file box: whole, on the next picture.
      if (!empty!) open(box.top);
      put(el.cloneNode(true), dl);
      continue;
    }
    for (let from = 0; from < text.length; ) {
      const to = cutPoint(text, from, limit!);
      if (to > from) {
        const part = el.cloneNode(false) as HTMLElement;
        part.textContent = text.data.slice(from, to);
        put(part, dl);
      }
      if (to < text.length) open(lineAt(text, to)!.top);
      from = to;
    }
  }
  return pieces;
}

async function drawPage(css: string, pageHtml: string, height: number): Promise<Blob> {
  const xhtml = new XMLSerializer().serializeToString(
    Object.assign(document.createElement("div"), { innerHTML: `<style>${css}</style>${pageHtml}` })
  );
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}">` +
    `<foreignObject width="100%" height="100%">${xhtml}</foreignObject></svg>`;
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();
  const c = document.createElement("canvas");
  c.width = WIDTH * SCALE;
  c.height = height * SCALE;
  const g = c.getContext("2d")!;
  g.scale(SCALE, SCALE);
  g.drawImage(img, 0, 0);
  return new Promise((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error("toBlob"))), "image/png"));
}

function save(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

export async function exportChatPng(conversationId: string, lang: Lang = "en"): Promise<void> {
  const w = EXPORT_WORDS[lang].media;
  const res = await fetch(`/inbox/${conversationId}/export?format=png`, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`export ${res.status}`);
  const { html, base } = (await res.json()) as { html: string; base: string };

  // Cleaned before it is laid out, so the heights measured are the heights drawn.
  const parsed = new DOMParser().parseFromString(xmlSafe(html), "text/html");
  const css = parsed.querySelector("style")?.textContent ?? "";
  const wrap = parsed.querySelector(".wrap");
  if (!wrap) throw new Error("no chat");

  // Video and voice cannot be drawn: say what was there. Photos go in inline.
  wrap.querySelectorAll("video").forEach((v) => v.replaceWith(fileBox(parsed, w.VIDEO)));
  wrap.querySelectorAll("audio").forEach((a) => a.replaceWith(fileBox(parsed, w.AUDIO)));
  let photos = 0;
  for (const img of [...wrap.querySelectorAll("img")]) {
    const link = img.closest("a");
    const url = photos++ < MAX_PHOTOS ? await photoDataUrl(img.getAttribute("src") ?? "") : null;
    if (url) {
      img.setAttribute("src", url);
      link?.replaceWith(img);
    } else (link ?? img).replaceWith(fileBox(parsed, w.IMAGE));
  }
  // Links mean nothing in a picture; keep their text.
  wrap.querySelectorAll("a").forEach((a) => a.replaceWith(Object.assign(parsed.createElement("div"), { className: a.className, textContent: a.textContent })));

  // Lay it out off-screen, in a shadow root so its CSS stays out of the app.
  const host = document.createElement("div");
  host.style.cssText = `position:fixed;left:-20000px;top:0;width:${WIDTH}px;`;
  document.body.appendChild(host);
  try {
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `<style>${css} .wrap{width:${WIDTH}px;max-width:none;margin:0}</style>`;
    const live = document.importNode(wrap, true) as HTMLElement;
    shadow.appendChild(live);
    await imagesReady(live);

    // Only a message no picture could hold is cut; every other bubble stays whole.
    for (const b of [...live.children] as HTMLElement[]) {
      if (b.classList.contains("row") && b.offsetHeight > MAX_MESSAGE_HEIGHT) b.replaceWith(...splitMessage(b));
    }

    // Cut at block boundaries: date lines and bubbles are never split.
    const blocks = [...live.children] as HTMLElement[];
    const pages: HTMLElement[][] = [];
    let cur: HTMLElement[] = [];
    let used = 0;
    for (const b of blocks) {
      const h = b.offsetHeight + 8;
      if (cur.length && used + h > PAGE_HEIGHT) {
        // A date line never ends a page: it moves down with the day it names.
        const carry = cur.length > 1 && cur[cur.length - 1].classList.contains("day") ? cur.pop()! : null;
        pages.push(cur);
        cur = carry ? [carry] : [];
        used = carry ? carry.offsetHeight + 8 : 0;
      }
      cur.push(b);
      used += h;
    }
    if (cur.length) pages.push(cur);

    const blobs: Blob[] = [];
    for (let i = 0; i < pages.length; i++) {
      const page = document.createElement("div");
      page.className = "wrap";
      page.style.cssText = `width:${WIDTH}px;max-width:none;margin:0;padding-bottom:16px`;
      // A page that opens mid-day repeats that day's date line, so every picture says its date.
      const first = pages[i][0];
      if (!first.classList.contains("day")) {
        const prevDay = blocks.slice(0, blocks.indexOf(first)).reverse().find((b) => b.classList.contains("day"));
        if (prevDay) page.appendChild(prevDay.cloneNode(true));
      }
      for (const b of pages[i]) page.appendChild(b.cloneNode(true));
      shadow.appendChild(page);
      const height = Math.ceil(page.getBoundingClientRect().height);
      const pageHtml = page.outerHTML;
      page.remove();
      blobs.push(await drawPage(`${css} .wrap{max-width:none;margin:0}`, pageHtml, height));
    }

    if (blobs.length === 1) return save(blobs[0], `${base}.png`);
    const pad = String(blobs.length).length;
    const entries = await Promise.all(
      blobs.map(async (b, i) => ({ name: `${base} - page ${String(i + 1).padStart(pad, "0")}.png`, data: new Uint8Array(await b.arrayBuffer()) }))
    );
    save(new Blob([buildZip(entries)], { type: "application/zip" }), `${base} (pictures).zip`);
  } finally {
    host.remove();
  }
}
