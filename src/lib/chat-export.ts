// A conversation as files, the way WhatsApp's own "Export chat" gives it
// (HC-0303): a .txt with one line per message — date, time to the second, who
// wrote it, what they wrote — plus a .html of the same messages laid out as
// chat bubbles, which reads like a screenshot and prints to PDF. Both are proof
// of who said what and when, for a dispute or a claim. The route
// (inbox/[id]/export) gathers the rows and the files; this only writes text.
// Pure, pinned by scripts/smoke-chat-export.mjs.

import { mediaCaption } from "@/lib/format";

const TZ = "Asia/Kuala_Lumpur";

export type ExportMedia = {
  kind: "IMAGE" | "DOCUMENT" | "AUDIO" | "VIDEO";
  fileName: string | null;
  /** Where the file sits in the zip, or null when it is not in it. */
  path: string | null;
  /** Why it is not in the zip. */
  omitted?: "not_included" | "too_large" | "unavailable";
};

export type ExportMessage = {
  at: Date;
  sender: string;
  out: boolean;
  text: string;
  fields?: Record<string, string> | null;
  media?: ExportMedia | null;
  failed?: boolean;
};

export type ExportHeader = {
  contactName: string;
  contactPhone: string;
  line: string | null;
  exportedBy: string;
  exportedAt: Date;
  /** true: files in the zip's media folder; "inline": photos shown in place (the PNG pictures). */
  withMedia: boolean | "inline";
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
  const safe = contactName.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 80);
  return `WhatsApp Chat with ${safe || "customer"}`;
}

/** A file's name inside the zip's media/ folder: numbered so two "image.jpg" never collide. */
export function mediaPath(n: number, fileName: string | null, kind: ExportMedia["kind"], ext: string | null): string {
  const base = (fileName ?? "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
  const fallback = { IMAGE: "photo", VIDEO: "video", AUDIO: "voice", DOCUMENT: "document" }[kind];
  let name = base || fallback;
  if (ext && !name.toLowerCase().endsWith(`.${ext}`)) name = `${name}.${ext}`;
  return `media/${String(n).padStart(4, "0")}-${name}`;
}

/** The words of a message row: the caption of a file (not its "[image]" placeholder), else the body. */
export function messageText(row: { type: string; body: string | null }, hasMedia: boolean): string {
  return hasMedia ? mediaCaption(row.body) : (row.body ?? "").trim();
}

const MEDIA_WORD = { IMAGE: "Photo", VIDEO: "Video", AUDIO: "Voice message", DOCUMENT: "Document" } as const;

function mediaLine(m: ExportMedia): string {
  if (m.path) return `<attached: ${m.path.replace(/^media\//, "")}>`;
  const what = m.fileName ? `${MEDIA_WORD[m.kind]}: ${m.fileName}` : MEDIA_WORD[m.kind];
  if (m.omitted === "too_large") return `<${what} — not in this export, the export size limit was reached>`;
  if (m.omitted === "unavailable") return `<${what} — no longer available>`;
  return `<Media omitted: ${what}>`;
}

function bodyLines(m: ExportMessage): string[] {
  const lines: string[] = [];
  if (m.media) lines.push(mediaLine(m.media));
  if (m.text) lines.push(...m.text.split(/\r?\n/));
  if (m.fields) for (const [k, v] of Object.entries(m.fields)) lines.push(`${k}: ${v}`);
  if (!lines.length) lines.push("<empty message>");
  if (m.failed) lines[lines.length - 1] += " (not delivered)";
  return lines;
}

function headerLines(h: ExportHeader): string[] {
  return [
    `Chat with ${h.contactName} (${h.contactPhone})`,
    ...(h.line ? [`On our WhatsApp line ${h.line}`] : []),
    `Exported from Houzs Connect by ${h.exportedBy} on ${exportStamp(h.exportedAt)}`,
    "All times are Malaysia time (GMT+8).",
    h.withMedia === "inline"
      ? "Photos are shown in place; other files are not included."
      : h.withMedia
        ? "Photos and files are in the media folder."
        : "Photos and files are not included in this export.",
  ];
}

/** The .txt: "22/12/2026, 19:28:05 - Syu (HZ): because need to have proof…", one message per line;
 *  a message with several lines continues on the lines under it, as in WhatsApp's export. */
export function chatText(h: ExportHeader, messages: ExportMessage[]): string {
  const out = headerLines(h).map((l) => `# ${l}`);
  out.push("");
  for (const m of messages) {
    const [first, ...rest] = bodyLines(m);
    out.push(`${exportStamp(m.at)} - ${m.sender}: ${first}`, ...rest);
  }
  return out.join("\r\n") + "\r\n";
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The path as an href: each folder and the file name URL-encoded. */
const href = (p: string) => p.split("/").map(encodeURIComponent).join("/");

function mediaHtml(m: ExportMedia): string {
  if (!m.path) return `<div class="file gone">${esc(mediaLine(m).slice(1, -1))}</div>`;
  const src = href(m.path);
  if (m.kind === "IMAGE") return `<a href="${src}"><img src="${src}" alt="${esc(m.fileName ?? "Photo")}"></a>`;
  if (m.kind === "VIDEO") return `<video controls preload="metadata" src="${src}"></video>`;
  if (m.kind === "AUDIO") return `<audio controls preload="metadata" src="${src}"></audio>`;
  return `<a class="file" href="${src}">${esc(m.fileName ?? m.path.replace(/^media\//, ""))}</a>`;
}

/** The .html: the same messages as chat bubbles, with a date line per day, the
 *  sender over each bubble and the time to the second under it. Prints to PDF. */
export function chatHtml(h: ExportHeader, messages: ExportMessage[]): string {
  const rows: string[] = [];
  let day = "";
  for (const m of messages) {
    const p = parts(m.at);
    if (p.date !== day) {
      day = p.date;
      rows.push(`<div class="day"><span>${p.date}</span></div>`);
    }
    const body: string[] = [];
    if (m.media) body.push(mediaHtml(m.media));
    if (m.text) body.push(`<div class="text">${esc(m.text)}</div>`);
    if (m.fields && Object.keys(m.fields).length)
      body.push(
        `<dl>${Object.entries(m.fields)
          .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
          .join("")}</dl>`
      );
    if (!body.length) body.push(`<div class="text muted">(empty message)</div>`);
    rows.push(
      `<div class="row ${m.out ? "out" : "in"}"><div class="bubble"><div class="who">${esc(m.sender)}</div>${body.join("")}` +
        `<div class="time">${m.failed ? '<span class="failed">Not delivered · </span>' : ""}${p.date} ${p.time}</div></div></div>`
    );
  }
  const head = headerLines(h)
    .map((l) => `<div>${esc(l)}</div>`)
    .join("");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(exportBaseName(h.contactName))}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #efeae2; }
  .wrap { max-width: 760px; margin: 0 auto; padding: 16px 12px 40px; background: #efeae2; font: 14px/1.45 -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Microsoft YaHei", "Noto Sans SC", sans-serif; color: #111b21; }
  .pageno { text-align: center; font-size: 11.5px; color: #667781; margin: 0 0 8px; }
  header { background: #fff; border-radius: 10px; padding: 12px 14px; margin-bottom: 12px; font-size: 12.5px; color: #54656f; }
  header div:first-child { font-size: 16px; font-weight: 600; color: #111b21; margin-bottom: 2px; }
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
  .muted { color: #8696a0; font-style: italic; }
  .time { text-align: right; font-size: 11px; color: #667781; margin-top: 2px; white-space: nowrap; }
  .failed { color: #c0392b; font-weight: 600; }
  img, video { display: block; max-width: 100%; max-height: 360px; border-radius: 6px; margin: 2px 0 4px; }
  audio { display: block; margin: 2px 0 4px; }
  .file { display: block; padding: 8px 10px; margin: 2px 0 4px; border-radius: 6px; background: rgba(0,0,0,.05); color: #111b21; text-decoration: none; word-break: break-all; }
  .file.gone { color: #667781; font-style: italic; }
  dl { margin: 4px 0; padding: 6px 8px; background: rgba(0,0,0,.04); border-radius: 6px; }
  dt { font-size: 11px; color: #667781; } dd { margin: 0 0 4px; font-weight: 500; white-space: pre-wrap; }
  @media print { body { background: #fff; } .wrap { max-width: none; padding: 0; } header, .day span, .bubble { box-shadow: none; border: 1px solid #ddd; } }
</style>
</head>
<body>
<div class="wrap">
<header>${head}</header>
${rows.join("\n")}
</div>
</body>
</html>
`;
}
