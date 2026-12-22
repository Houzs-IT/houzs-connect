import { Fragment } from "react";

export type TextPart = { kind: "text"; text: string } | { kind: "link"; text: string; href: string };

const URL_RE = /\b(?:https?:\/\/|www\.)[!\x23-\x26(-;=?-~]+/gi;
const TRAILING = /[.,;:!?)\]}>'"\u3002\uFF0C\uFF01\uFF1F]+$/;

/** Message text split into plain runs and web links (http://, https:// or www.); a trailing full stop or bracket stays text. */
export function splitLinks(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const start = m.index ?? 0;
    let url = m[0].replace(TRAILING, "");
    const count = (s: string, c: string) => s.split(c).length - 1;
    if (m[0].charAt(url.length) === ")" && count(url, "(") > count(url, ")")) url += ")";
    if (!url || /^(https?:\/\/|www\.)$/i.test(url)) continue;
    if (start > last) parts.push({ kind: "text", text: text.slice(last, start) });
    parts.push({ kind: "link", text: url, href: /^www\./i.test(url) ? `https://${url}` : url });
    last = start + url.length;
  }
  if (last < text.length) parts.push({ kind: "text", text: text.slice(last) });
  return parts;
}

/** Text with every web link in it clickable, opening in a new tab. */
export function Linkified({ text }: { text: string }) {
  return (
    <>
      {splitLinks(text).map((p, i) =>
        p.kind === "link" ? (
          <a
            key={i}
            href={p.href}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all underline underline-offset-2 hover:opacity-80"
          >
            {p.text}
          </a>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        )
      )}
    </>
  );
}
