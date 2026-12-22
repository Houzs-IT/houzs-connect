// A conversation as files, the way WhatsApp's own "Export chat" gives it
// (HC-0303): a .txt with one line per message — date, time to the second, who
// wrote it, what they wrote — plus a .html of the same messages laid out as
// chat bubbles, which reads like a screenshot and prints to PDF. Both are proof
// of who said what and when, for a dispute or a claim. The route
// (inbox/[id]/export) gathers the rows; this only writes text.
// Pure, pinned by scripts/smoke-chat-export.mjs.

import { mediaCaption } from "@/lib/format";
import { DICTS, fmt, type Lang } from "@/lib/i18n/dict";

const TZ = "Asia/Kuala_Lumpur";

export type ExportMedia = {
  kind: "IMAGE" | "DOCUMENT" | "AUDIO" | "VIDEO";
  fileName: string | null;
  /** Where the PNG export fetches the file from (our media route). Null in the text
   *  zip, which has no files and says so instead. */
  path: string | null;
};

export type ExportMessage = {
  at: Date;
  sender: string;
  out: boolean;
  text: string;
  fields?: Record<string, string> | null;
  media?: ExportMedia | null;
  /** The customer tapped a button about this delivery date (engine.ts stampTapDate)… */
  proposedDate?: string | null;
  /** …on a message a newer one had replaced, so the tap was not counted. */
  stale?: boolean;
  failed?: boolean;
};

const parts = (d: Date) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value])
  );
  return { date: `${p.day}/${p.month}/${p.year}`, time: `${p.hour}:${p.minute}:${p.second}` };
};

/** "22/12/2026, 19:28:05" — Malaysia time, to the second. */
export function exportStamp(d: Date): string {
  const p = parts(d);
  return `${p.date}, ${p.time}`;
}

/** "WhatsApp Chat with Syu (HZ)", safe as a file name on Windows, Mac and phones. */
export function exportBaseName(contactName: string): string {
  // Half an emoji (a lone surrogate) makes encodeURIComponent throw, so none may come in,
  // and the cut to 80 counts whole characters so it cannot make one.
  const safe = contactName.replace(/[\\/:*?"<>|\x00-\x1f]|\p{Surrogate}/gu, "_").replace(/\s+/g, " ").trim();
  return `WhatsApp Chat with ${Array.from(safe).slice(0, 80).join("").trim() || "customer"}`;
}

/** The words of a message row: the caption of a file (not its "[image]" placeholder), else the body. */
export function messageText(row: { type: string; body: string | null }, hasMedia: boolean): string {
  return hasMedia ? mediaCaption(row.body) : (row.body ?? "").trim();
}

/** The few words the export writes itself, in the exporter's language (the
 *  Connect EN / 中文 switch). What people wrote is never translated. */
export const EXPORT_WORDS = {
  en: {
    media: { IMAGE: "Photo", VIDEO: "Video", AUDIO: "Voice message", DOCUMENT: "Document" },
    omitted: (what: string) => `<Media omitted: ${what}>`,
    empty: "<empty message>",
    notDelivered: "not delivered",
    bot: "Bot",
  },
  zh: {
    media: { IMAGE: "图片", VIDEO: "视频", AUDIO: "语音", DOCUMENT: "文件" },
    omitted: (what: string) => `<未导出媒体：${what}>`,
    empty: "<空消息>",
    notDelivered: "未送达",
    bot: "机器人",
  },
} satisfies Record<Lang, unknown>;
export type ExportWords = (typeof EXPORT_WORDS)["en"];

function mediaLine(m: ExportMedia, w: ExportWords): string {
  return w.omitted(m.fileName ? `${w.media[m.kind]}: ${m.fileName}` : w.media[m.kind]);
}

/** What a tap on a date opener was about, in the chat page's own words (Thread.tsx tapMark). */
function tapLine(m: ExportMessage, lang: Lang): string | null {
  const s = DICTS[lang].service;
  if (m.stale) return m.proposedDate ? fmt(s.tapStaleDate, { date: m.proposedDate }) : s.tapStale;
  return m.proposedDate ? `📅 ${m.proposedDate}` : null;
}

/** Everything some program shows as a new line, not only \n. */
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c-\x1e\u0085\u2028\u2029]/;

function bodyLines(m: ExportMessage, w: ExportWords, lang: Lang): string[] {
  const lines: string[] = [];
  if (m.media) lines.push(mediaLine(m.media, w));
  if (m.text) lines.push(m.text);
  if (m.fields) for (const [k, v] of Object.entries(m.fields)) lines.push(`${k}: ${v}`);
  if (!lines.length) lines.push(w.empty);
  if (m.failed) lines[lines.length - 1] += ` (${w.notDelivered})`;
  const tap = tapLine(m, lang);
  if (tap) lines.push(tap);
  // Split last, so a line break inside a caption, file name or form answer counts too.
  return lines.flatMap((l) => l.split(LINE_BREAK));
}

/** The .txt: "22/12/2026, 19:28:05 - Syu (HZ): because need to have proof…", one message per line.
 *  A message's other lines go under it, each set in by 4 spaces: only a real message starts at the
 *  left edge, so a customer cannot type a line that passes for one of ours. */
export function chatText(messages: ExportMessage[], lang: Lang = "en"): string {
  const w = EXPORT_WORDS[lang];
  const out: string[] = [];
  for (const m of messages) {
    const [first, ...rest] = bodyLines(m, w, lang);
    const sender = m.sender.split(LINE_BREAK).join(" ");
    out.push(`${exportStamp(m.at)} - ${sender}: ${first}`, ...rest.map((l) => `    ${l}`));
  }
  return out.join("\r\n") + "\r\n";
}

/** Text without the characters XML 1.0 does not allow (a vertical tab pasted from Word, half an
 *  emoji): one of them anywhere makes the PNG export's SVG unreadable. Tabs, line breaks, emoji
 *  and Chinese stay. */
export function xmlSafe(s: string): string {
  return s.replace(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, "");
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The path as an href: each part URL-encoded. */
const href = (p: string) => p.split("/").map(encodeURIComponent).join("/");

function mediaHtml(m: ExportMedia, w: ExportWords): string {
  if (!m.path) return `<div class="file gone">${esc(mediaLine(m, w).slice(1, -1))}</div>`;
  const src = href(m.path);
  if (m.kind === "IMAGE") return `<a href="${src}"><img src="${src}" alt="${esc(m.fileName ?? w.media.IMAGE)}"></a>`;
  if (m.kind === "VIDEO") return `<video controls preload="metadata" src="${src}"></video>`;
  if (m.kind === "AUDIO") return `<audio controls preload="metadata" src="${src}"></audio>`;
  return `<a class="file" href="${src}">${esc(m.fileName ?? w.media.DOCUMENT)}</a>`;
}

/** The .html: the same messages as chat bubbles, with a date line per day, the
 *  sender over each bubble and the time to the second under it. Prints to PDF. */
export function chatHtml(contactName: string, messages: ExportMessage[], lang: Lang = "en"): string {
  const w = EXPORT_WORDS[lang];
  const rows: string[] = [];
  let day = "";
  for (const m of messages) {
    const p = parts(m.at);
    if (p.date !== day) {
      day = p.date;
      rows.push(`<div class="day"><span>${p.date}</span></div>`);
    }
    const body: string[] = [];
    if (m.media) body.push(mediaHtml(m.media, w));
    if (m.text) body.push(`<div class="text">${esc(m.text)}</div>`);
    if (m.fields && Object.keys(m.fields).length)
      body.push(
        `<dl>${Object.entries(m.fields)
          .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
          .join("")}</dl>`
      );
    const tap = tapLine(m, lang);
    if (!body.length) body.push(`<div class="text muted">${esc(w.empty.slice(1, -1))}</div>`);
    if (tap) body.push(`<div class="tap">${esc(tap)}</div>`);
    rows.push(
      `<div class="row ${m.out ? "out" : "in"}"><div class="bubble"><div class="who">${esc(m.sender)}</div>${body.join("")}` +
        `<div class="time">${m.failed ? `<span class="failed">${esc(w.notDelivered[0].toUpperCase() + w.notDelivered.slice(1))} · </span>` : ""}${p.date} ${p.time}</div></div></div>`
    );
  }
  return `<!DOCTYPE html>
<html lang="${lang === "zh" ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(exportBaseName(contactName))}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #efeae2; }
  .wrap { max-width: 760px; margin: 0 auto; padding: 16px 12px 40px; background: #efeae2; font: 14px/1.45 -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Microsoft YaHei", "Noto Sans SC", sans-serif; color: #111b21; }
  .day { text-align: center; margin: 14px 0 8px; }
  .day span { background: #fff; color: #54656f; font-size: 12px; padding: 4px 10px; border-radius: 8px; box-shadow: 0 1px 1px rgba(0,0,0,.08); }
  .row { display: flex; margin: 3px 0; }
  .row.out { justify-content: flex-end; }
  .bubble { max-width: 75%; padding: 6px 9px 4px; border-radius: 8px; box-shadow: 0 1px 1px rgba(0,0,0,.1); break-inside: avoid; page-break-inside: avoid; }
  .in .bubble { background: #fff; border-top-left-radius: 2px; }
  .out .bubble { background: #d9fdd3; border-top-right-radius: 2px; }
  .who { font-size: 12.5px; font-weight: 600; color: #1f7aa8; margin-bottom: 2px; }
  .out .who { color: #027e5f; }
  .text { white-space: pre-wrap; word-wrap: break-word; }
  .tap { font-size: 11.5px; font-weight: 500; color: #667781; margin-top: 2px; }
  .muted { color: #8696a0; font-style: italic; }
  .time { text-align: right; font-size: 11px; color: #667781; margin-top: 2px; white-space: nowrap; }
  .failed { color: #c0392b; font-weight: 600; }
  img, video { display: block; max-width: 100%; max-height: 360px; border-radius: 6px; margin: 2px 0 4px; }
  audio { display: block; margin: 2px 0 4px; }
  .file { display: block; padding: 8px 10px; margin: 2px 0 4px; border-radius: 6px; background: rgba(0,0,0,.05); color: #111b21; text-decoration: none; word-break: break-all; }
  .file.gone { color: #667781; font-style: italic; }
  dl { margin: 4px 0; padding: 6px 8px; background: rgba(0,0,0,.04); border-radius: 6px; }
  dt, dd { overflow-wrap: anywhere; }
  dt { font-size: 11px; color: #667781; } dd { margin: 0 0 4px; font-weight: 500; white-space: pre-wrap; }
  @media print { body { background: #fff; } .wrap { max-width: none; padding: 0; } .day span, .bubble { box-shadow: none; border: 1px solid #ddd; } }
</style>
</head>
<body>
<div class="wrap">
${rows.join("\n")}
</div>
</body>
</html>
`;
}
