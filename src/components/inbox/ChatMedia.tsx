"use client";

import { useState } from "react";
import { FileViewer, viewOfName, type PreviewView } from "@/components/FilePreview";

type Labels = { gone: string; open: string; download: string; noPreview: string; close: string };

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
  // The open viewer: what we already know the file to be, or null to let the
  // viewer read the type off the response (a document with no telling name).
  const [viewer, setViewer] = useState<{ view: PreviewView | null } | null>(null);

  const overlay = viewer && (
    <FileViewer src={src} name={fileName} view={viewer.view} labels={labels} onClose={() => setViewer(null)} />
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
        {/* A fixed frame, the same size loading and loaded: the size is not stored
            (WhatsApp sends none), so an unsized image pushed the thread down by up
            to 288 px as it arrived (audit 2026-12-17). */}
        <button
          type="button"
          onClick={() => setViewer({ view: "image" })}
          className="block h-60 w-60 max-w-full cursor-zoom-in overflow-hidden rounded-[10px] bg-[var(--color-surface-dim)]"
          title={labels.open}
          data-chat-image-frame
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- streamed from Meta via our own route, not a static asset */}
          <img
            src={src}
            alt={fileName ?? ""}
            loading="lazy"
            onError={() => setGone(true)}
            className="h-full w-full object-contain"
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
        onClick={() => setViewer({ view: viewOfName(fileName) })}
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
