"use client";

import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** What the viewer can show for a file — or "none": nothing in-browser. */
export type PreviewView = "image" | "pdf" | "audio" | "video" | "none";
export type PreviewLabels = { download: string; noPreview: string; close: string };

export const viewOfName = (name: string | null | undefined): PreviewView | null => {
  if (!name) return null;
  if (/\.pdf$/i.test(name)) return "pdf";
  if (/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name)) return "image";
  return null;
};

export const viewOfMime = (mime: string): PreviewView =>
  /^application\/pdf\b/i.test(mime)
    ? "pdf"
    : /^image\/(png|jpe?g|gif|webp|avif|bmp)\b/i.test(mime)
      ? "image"
      : /^audio\//i.test(mime)
        ? "audio"
        : /^video\//i.test(mime)
          ? "video"
          : "none";

/**
 * A file opened over the page instead of in a new tab: pictures, PDFs, voice
 * notes and videos render; anything the browser cannot show gets a file card.
 * There is always a Download button. Esc, the close button or the backdrop
 * dismiss it; it is a [role="dialog"], so page-level Esc handlers step aside.
 *
 * `view` is what the caller already knows about the file. Leave it out and the
 * type is read off the response's content-type. A PDF is always fetched and
 * shown from a blob: an <iframe> pointed straight at a route that answers
 * `content-disposition: attachment` would download instead of display.
 */
export function FileViewer({
  src,
  name,
  view: hint = null,
  downloadHref,
  labels,
  onClose,
}: {
  src: string;
  name?: string | null;
  view?: PreviewView | null;
  downloadHref?: string;
  labels: PreviewLabels;
  onClose: () => void;
}) {
  const needsFetch = hint === null || hint === "pdf";
  // Set only from the fetch below (unknown type, or a PDF to load).
  const [fetched, setFetched] = useState<{ view: PreviewView; url?: string } | null>(null);
  // A picture or player that would not load: fall back to the file card.
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (!needsFetch) return;
    const ctl = new AbortController();
    let url: string | null = null;
    fetch(src, { signal: ctl.signal })
      .then(async (r) => {
        const view: PreviewView = !r.ok ? "none" : (hint ?? viewOfMime(r.headers.get("content-type") ?? ""));
        if (view === "pdf") {
          const body = await r.blob();
          if (ctl.signal.aborted) return;
          url = URL.createObjectURL(new Blob([body], { type: "application/pdf" }));
          setFetched({ view, url });
        } else {
          setFetched({ view });
          // Only the headers were needed; the <img>/player makes its own request.
          ctl.abort();
        }
      })
      .catch(() => {
        if (!ctl.signal.aborted) setFetched({ view: "none" });
      });
    return () => {
      ctl.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [src, hint, needsFetch]);

  // null = still finding out what the file is.
  const view: PreviewView | null = failed ? "none" : needsFetch ? (fetched?.view ?? null) : hint;
  const title = name || labels.download;
  const stop = (e: React.MouseEvent) => e.stopPropagation();

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      {view === "image" ? (
        // eslint-disable-next-line @next/next/no-img-element -- streamed via our own route, not a static asset
        <img src={src} alt={name ?? ""} onClick={stop} onError={() => setFailed(true)} className="max-h-full max-w-full rounded-[8px] object-contain" />
      ) : view === "pdf" && fetched?.url ? (
        <iframe src={fetched.url} title={title} className="h-[86vh] w-[92vw] max-w-[960px] rounded-[8px] border-0 bg-white" />
      ) : view === "video" ? (
        <video src={src} controls autoPlay onClick={stop} onError={() => setFailed(true)} className="max-h-full max-w-full rounded-[8px] bg-black" />
      ) : (
        <div onClick={stop} className="flex w-[92vw] max-w-[420px] flex-col items-center gap-3 rounded-[12px] bg-[var(--color-surface)] px-6 py-8 text-center">
          <span className="grid h-12 w-12 place-items-center rounded-[10px] bg-[var(--color-pastel-blue)] text-[20px] text-[var(--color-pastel-blue-ink)]">
            {view === "audio" ? "♪" : "▤"}
          </span>
          {name && <span className="max-w-full break-words text-[13.5px] font-semibold text-[var(--color-ink)]">{name}</span>}
          {view === "audio" ? (
            <audio src={src} controls autoPlay onError={() => setFailed(true)} className="w-full" />
          ) : (
            <span className="text-[13px] text-[var(--color-faint)]">{view === null ? "…" : labels.noPreview}</span>
          )}
        </div>
      )}

      <a
        href={downloadHref ?? src}
        download={name ?? ""}
        onClick={stop}
        className="absolute bottom-5 right-5 rounded-[8px] bg-white/90 px-3 py-1.5 text-[13px] font-semibold text-black hover:bg-white"
      >
        ↓ {labels.download}
      </a>
      <button
        type="button"
        onClick={onClose}
        aria-label={labels.close}
        className="absolute right-4 top-4 grid h-9 w-9 place-items-center rounded-full bg-white/90 text-[18px] text-black hover:bg-white"
      >
        ×
      </button>
    </div>,
    document.body,
  );
}

/**
 * Anything clickable that opens a file in the viewer — a thumbnail, a file
 * name, a chip. A client island, so a server-rendered page can use it too.
 */
export function PreviewButton({
  src,
  name,
  view,
  downloadHref,
  labels,
  className,
  title,
  children,
}: {
  src: string;
  name?: string | null;
  view?: PreviewView | null;
  downloadHref?: string;
  labels: PreviewLabels;
  className?: string;
  title?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        title={title}
        className={className}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
      >
        {children}
      </button>
      {open && <FileViewer src={src} name={name} view={view} downloadHref={downloadHref} labels={labels} onClose={() => setOpen(false)} />}
    </>
  );
}
