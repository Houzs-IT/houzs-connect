"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

type Labels = { gone: string; open: string; download: string; noPreview: string; close: string };

/** What the viewer can show for a file: a picture, a PDF, or nothing in-browser. */
type View = "image" | "pdf" | "none";

const viewOfName = (name: string | null): View | null => {
  if (!name) return null;
  if (/\.pdf$/i.test(name)) return "pdf";
  if (/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name)) return "image";
  return null;
};

const viewOfMime = (mime: string): View =>
  /^application\/pdf\b/i.test(mime) ? "pdf" : /^image\/(png|jpe?g|gif|webp|avif|bmp)\b/i.test(mime) ? "image" : "none";

/**
 * A picture or file inside a chat bubble. Images show inline, voice notes and
 * videos get a player, other files show as a named file. Clicking a picture or
 * a file opens a viewer INSIDE the conversation — never a new tab: pictures and
 * PDFs render, anything the browser cannot show gets a file card. The viewer
 * always has a Download button. Meta only keeps media for a limited time, so a
 * picture that no longer loads says so instead of showing a broken image.
 */
export function ChatMedia({
  src,
  kind,
  fileName,
  labels,
}: {
  src: string;
  kind: "IMAGE" | "DOCUMENT" | "AUDIO" | "VIDEO";
  fileName: string | null;
  labels: Labels;
}) {
  const [gone, setGone] = useState(false);
  // A voice note is Ogg Opus, which older Safari cannot play: fall back to the
  // file card rather than claiming the file is gone.
  const [cannotPlay, setCannotPlay] = useState(false);
  // The open viewer. `view` is null while we are still asking the server what
  // the file is (a document with no telling file name).
  const [viewer, setViewer] = useState<{ view: View | null } | null>(null);

  useEffect(() => {
    if (!viewer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setViewer(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewer]);

  const openFile = () => {
    const known = viewOfName(fileName);
    setViewer({ view: known });
    if (known) return;
    // No telling extension: read the type off the response headers, then drop
    // the body (the viewer's own request reuses the browser cache).
    const ctl = new AbortController();
    fetch(src, { signal: ctl.signal })
      .then((r) => {
        const view = r.ok ? viewOfMime(r.headers.get("content-type") ?? "") : "none";
        ctl.abort();
        setViewer((v) => (v ? { view } : v));
      })
      .catch(() => setViewer((v) => (v ? { view: "none" } : v)));
  };

  const close = () => setViewer(null);

  const overlay =
    viewer &&
    createPortal(
      <div
        className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-4"
        onClick={close}
        role="dialog"
        aria-modal="true"
        aria-label={fileName ?? labels.open}
      >
        {viewer.view === "image" ? (
          // eslint-disable-next-line @next/next/no-img-element -- streamed via our own route, not a static asset
          <img
            src={src}
            alt={fileName ?? ""}
            onClick={(e) => e.stopPropagation()}
            className="max-h-full max-w-full rounded-[8px] object-contain"
          />
        ) : viewer.view === "pdf" ? (
          <iframe
            src={src}
            title={fileName ?? labels.open}
            onClick={(e) => e.stopPropagation()}
            className="h-[86vh] w-[92vw] max-w-[960px] rounded-[8px] border-0 bg-white"
          />
        ) : (
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-[92vw] max-w-[420px] flex-col items-center gap-3 rounded-[12px] bg-[var(--color-surface)] px-6 py-8 text-center"
          >
            <span className="grid h-12 w-12 place-items-center rounded-[10px] bg-[var(--color-pastel-blue)] text-[20px] text-[var(--color-pastel-blue-ink)]">▤</span>
            <span className="max-w-full break-words text-[13.5px] font-semibold text-[var(--color-ink)]">{fileName ?? labels.open}</span>
            <span className="text-[13px] text-[var(--color-faint)]">{viewer.view === null ? "…" : labels.noPreview}</span>
          </div>
        )}

        <a
          href={src}
          download={fileName ?? ""}
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-5 right-5 rounded-[8px] bg-white/90 px-3 py-1.5 text-[13px] font-semibold text-black hover:bg-white"
        >
          ↓ {labels.download}
        </a>
        <button
          type="button"
          onClick={close}
          aria-label={labels.close}
          className="absolute right-4 top-4 grid h-9 w-9 place-items-center rounded-full bg-white/90 text-[18px] text-black hover:bg-white"
        >
          ×
        </button>
      </div>,
      document.body,
    );

  if (kind === "AUDIO" && !cannotPlay) {
    return <audio controls preload="metadata" src={src} onError={() => setCannotPlay(true)} className="max-w-full" />;
  }

  if (kind === "VIDEO" && !cannotPlay) {
    return <video controls preload="metadata" src={src} onError={() => setCannotPlay(true)} className="max-h-72 max-w-full rounded-[10px]" />;
  }

  if (kind === "IMAGE" && !gone) {
    return (
      <>
        <button type="button" onClick={() => setViewer({ view: "image" })} className="block cursor-zoom-in" title={labels.open}>
          {/* eslint-disable-next-line @next/next/no-img-element -- streamed from Meta via our own route, not a static asset */}
          <img
            src={src}
            alt={fileName ?? ""}
            loading="lazy"
            onError={() => setGone(true)}
            className="max-h-72 max-w-full rounded-[10px] object-contain"
          />
        </button>
        {overlay}
      </>
    );
  }

  if (gone) {
    return <p className="text-[12px] italic text-[var(--color-faint)]">{labels.gone}</p>;
  }

  return (
    <>
      <button
        type="button"
        onClick={openFile}
        title={labels.open}
        className="flex max-w-full items-center gap-2.5 rounded-[10px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-left text-[12.5px] text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
      >
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] bg-[var(--color-pastel-blue)] text-[13px] text-[var(--color-pastel-blue-ink)]">▤</span>
        <span className="min-w-0 truncate font-medium">{fileName ?? labels.open}</span>
      </button>
      {overlay}
    </>
  );
}
